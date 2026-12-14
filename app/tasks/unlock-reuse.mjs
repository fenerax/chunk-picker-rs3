import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { constants as zlibConstants, crc32, gzipSync, gunzip, gunzipSync } from 'node:zlib';
import { hasResidentIdentities } from '../core/resident-copy.mjs';
import { identityJSONParts } from './identity-dictionary.mjs';
import { PLAY_V2_FIELDS, PLAY_V2_DIGEST, isCatalogueDigest } from '../play-v2-fields.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value) ?? 'null').digest('hex');
const staticFields = new Set(['tasks', 'identityRegistry', 'legacy']);
const gunzipAsync = promisify(gunzip);
const validPrefixMetadata = (value, raw) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === 2 && Object.hasOwn(value, 'crc32') && Object.hasOwn(value, 'rawLength')
  && Number.isInteger(value.crc32) && value.crc32 >= 0 && value.crc32 <= 0xffffffff
  && Number.isSafeInteger(value.rawLength) && value.rawLength === raw.byteLength - 1;
// One stored projection: a synchronous read for existing callers and an
// asynchronous one that request handlers await first, so inflating a retained
// list never blocks the HTTP thread. Both fill the same memo.
function inflater(buffer, finalByte, flushed) {
  const options = flushed ? { finishFlush: zlibConstants.Z_SYNC_FLUSH } : {};
  let bytes, pending;
  const finish = prefix => bytes ??= finalByte === undefined ? prefix : Buffer.concat([prefix, Buffer.from([finalByte])]);
  return { read: () => bytes ?? finish(gunzipSync(buffer, options)),
    load: () => bytes ? Promise.resolve(bytes) : pending ??= gunzipAsync(buffer, options).then(finish) };
}

/** Calculation snapshots own immutable trees. Cache their large catalogue and
 * registry digests without retaining those trees. Everything else is hashed on
 * each call. Roll bookkeeping is not consumed by task/access calculation;
 * actual unlocked chunks, personal progress, rules and overrides all remain.
 * Preferences follow storage's display-only gameplay-fingerprint boundary. */
function createStateReuseFingerprint({ ownedCatalogueSemantics = false, ignoreNonBacklogTaskStatus = false } = {}) {
  const staticDigests = new WeakMap();
  const fieldDigest = (value, serialized) => {
    if (!staticDigests.has(value) && hasResidentIdentities({ identityRegistry: value })) {
      const hash = createHash('sha256'); for (const part of identityJSONParts(value)) hash.update(part);
      staticDigests.set(value, hash.digest('hex'));
    }
    if (!staticDigests.has(value)) staticDigests.set(value, serialized === undefined ? digest(value) : createHash('sha256').update(serialized).digest('hex'));
    return staticDigests.get(value);
  };
  const projectMember = ({ selected, pendingRoll, blacklisted, preferences, journal, notes, chunkColours, chunkColourNames, ...member }) => {
    if (!ignoreNonBacklogTaskStatus) return member;
    // Built-in roll pools and automatic travel only read explicit backlogs from
    // taskStatus (app/core/travel-inputs.mjs). Challenge ticks, favorites, notes
    // and backlog reasons cannot change roll eligibility or partner connections.
    const backlogs = Object.entries(member.taskStatus ?? {})
      .filter(([, status]) => Object.hasOwn(status, 'backlogged'))
      .map(([id, status]) => [id, status.backlogged]);
    return { ...member, taskStatus: backlogs };
  };
  const fingerprint = state => {
    const fields = [];
    if (ownedCatalogueSemantics && hasResidentIdentities(state) && state.provenance?.ownedCatalogue) fields.push(['ownedCatalogue', digest(state.provenance.ownedCatalogue)]);
    for (const key of Object.keys(state).sort()) {
      if (['revision', 'history', 'provenance', 'taskClaims', 'progressSnapshots', 'finishLine', 'groupGoals', 'ruleReviews'].includes(key)) continue;
      let value = state[key];
      // Chunk notes are text for people; no task or access rule reads them.
      if (key === 'members') value = value.map(projectMember);
      const reusable = staticFields.has(key) && value && typeof value === 'object';
      fields.push([key, reusable ? fieldDigest(value) : digest(value)]);
    }
    return digest(fields);
  };
  // Durable preparation already serialized these exact private object trees.
  fingerprint.exportStatic = (state, serializedFields) => Object.fromEntries([...staticFields]
    .filter(key => state[key] && typeof state[key] === 'object').map(key => [key, fieldDigest(state[key], serializedFields?.get(state[key]))]));
  fingerprint.seedStatic = (state, digests) => {
    for (const key of staticFields) if (state[key] && typeof state[key] === 'object' && Object.hasOwn(digests, key))
      staticDigests.set(state[key], digests[key]);
  };
  return fingerprint;
}

export function createTaskReuseFingerprint({ ownedCatalogueSemantics = false } = {}) {
  return createStateReuseFingerprint({ ownedCatalogueSemantics, ignoreNonBacklogTaskStatus: false });
}

export function createRollPoolTaskFingerprint({ ownedCatalogueSemantics = false } = {}) {
  return createStateReuseFingerprint({ ownedCatalogueSemantics, ignoreNonBacklogTaskStatus: true });
}

/** Mutable/direct callers receive a fresh calculation every time. */
export const taskReuseInputKey = state => createTaskReuseFingerprint()(state);

/** The prediction response cache and this cache divide one total byte budget.
 * Compress raw worker projections on the scheduler's main thread, releasing
 * their large shared buffers. Prepared main-thread gzip prefixes are accepted
 * unchanged. Inflate projections lazily (`loadPlayJSON(key)` asynchronously)
 * and evict complete prediction origins together. Digest-tagged compact play-v2
 * twins are optional: the worker prepares their gzip prefixes, a shared buffer
 * once, and they are counted with their entry. A twin that arrives unprepared
 * or malformed is dropped, never compressed here. Twins never displace play-v1:
 * over budget, admission strips them first and only then evicts or skips.
 * Priority: explicit Preview 3, pending roll 2, selected 1, bulk pool 0. */
export function createUnlockResultCache({ limit, byteLimit }) {
  const entries = new Map();
  const projectionKeys = ['playJSON', 'duoJSON', 'duoSidebarJSON'];
  const compactKeys = projectionKeys.map(key => PLAY_V2_FIELDS[key]);
  // Compact twins arrive with worker-prepared gzip prefixes of their bytes
  // without the final object brace, and that prefix's trailer metadata.
  const compactTwins = message => {
    if (!isCatalogueDigest(message[PLAY_V2_DIGEST])) return undefined;
    const records = new Map(), twins = {};
    for (const key of compactKeys) {
      const shared = message[key];
      if (shared === undefined) continue;
      const prefix = message.gzipJSONPrefixes?.[key], metadata = message.gzipJSONPrefixMetadata?.[key];
      if (!(shared instanceof SharedArrayBuffer) || !shared.byteLength || Buffer.from(shared).at(-1) !== 125
        || !(prefix instanceof SharedArrayBuffer) || !prefix.byteLength || !validPrefixMetadata(metadata, shared)) return undefined;
      if (!records.has(shared)) records.set(shared, { buffer: Buffer.from(new Uint8Array(prefix)), finalByte: 125,
        metadata: { crc32: metadata.crc32, rawLength: metadata.rawLength }, rawLength: shared.byteLength });
      twins[key] = records.get(shared);
    }
    return Object.keys(twins).length ? { digest: message[PLAY_V2_DIGEST], twins, records: [...records.values()] } : undefined;
  };
  const stripCompact = entry => {
    if (!entry.compact) return;
    entry.bytes -= entry.compactBytes; entry.rawBytes -= entry.compactRawBytes;
    entry.compact = undefined; entry.compactBytes = 0; entry.compactRawBytes = 0;
  };
  let bytes = 0, rawBytes = 0, hits = 0, admitted = 0, skipped = 0;
  const remove = key => {
    const entry = entries.get(key);
    if (entry) { bytes -= entry.bytes; rawBytes -= entry.rawBytes; entries.delete(key); }
  };
  const origin = (key, entry) => entry.predictionKey === undefined ? `entry:${key}` : `prediction:${entry.predictionKey}`;
  const valid = message => message && typeof message.taskInputKey === 'string' && /^[a-f0-9]{64}$/.test(message.taskInputKey)
    && typeof message.memberId === 'string' && Number.isSafeInteger(message.sourceRevision) && message.sourceRevision >= 0
    && projectionKeys.every(key => message[key] instanceof SharedArrayBuffer)
    // Compact twin prefixes are checked by compactTwins, which drops only them.
    && (message.gzipJSONPrefixes === undefined || message.gzipJSONPrefixes !== null && typeof message.gzipJSONPrefixes === 'object'
      && !Array.isArray(message.gzipJSONPrefixes) && Object.entries(message.gzipJSONPrefixes).every(([key, prefix]) => compactKeys.includes(key)
        || projectionKeys.includes(key) && prefix instanceof SharedArrayBuffer && prefix.byteLength > 0 && Buffer.from(message[key]).at(-1) === 125))
    && (message.gzipJSONPrefixMetadata === undefined || message.gzipJSONPrefixMetadata !== null && typeof message.gzipJSONPrefixMetadata === 'object'
      && !Array.isArray(message.gzipJSONPrefixMetadata) && Object.entries(message.gzipJSONPrefixMetadata).every(([key, value]) => compactKeys.includes(key)
        || projectionKeys.includes(key) && message.gzipJSONPrefixes?.[key] instanceof SharedArrayBuffer && validPrefixMetadata(value, message[key])));
  const cache = {
    admit(message, priority = 0, predictionKey) { return cache.admitMany([message], priority, predictionKey); },
    admitMany(messages, priority = 0, predictionKey) {
      if (!Array.isArray(messages) || !messages.length || !messages.every(valid)
        || !Number.isInteger(priority) || priority < 0 || priority > 3
        || predictionKey !== undefined && typeof predictionKey !== 'string') return false;
      const staged = new Map();
      for (const message of messages) {
        const key = JSON.stringify([message.taskInputKey, message.memberId]), previous = entries.get(key);
        if (staged.has(key)) return false;
        const retainedOrigin = predictionKey ?? previous?.predictionKey;
        const metadata = { taskInputKey: message.taskInputKey, memberId: message.memberId, sourceRevision: message.sourceRevision };
        const metadataBytes = Buffer.byteLength(JSON.stringify([message.taskInputKey, message.memberId, message.sourceRevision,
          ...(retainedOrigin === undefined ? [] : [retainedOrigin])]));
        const finalBytes = {}, prefixMetadata = {}, projections = Object.fromEntries(projectionKeys.map(key => {
          const raw = Buffer.from(message[key]);
          // A final object brace can be supplied by a tiny response suffix.
          // Store only one compressed representation; get restores exact bytes.
          if (raw.at(-1) === 125) finalBytes[key] = 125;
          const prepared = message.gzipJSONPrefixes?.[key];
          if (prepared) {
            if (message.gzipJSONPrefixMetadata?.[key]) prefixMetadata[key] = { ...message.gzipJSONPrefixMetadata[key] };
            return [key, Buffer.from(new Uint8Array(prepared))];
          }
          if (finalBytes[key] === undefined) return [key, gzipSync(raw, { level: 1 })];
          const prefix = raw.subarray(0, -1);
          prefixMetadata[key] = { crc32: crc32(prefix), rawLength: prefix.length };
          return [key, gzipSync(prefix, { level: 1, finishFlush: zlibConstants.Z_SYNC_FLUSH })];
        }));
        const prefixMetadataBytes = Object.keys(prefixMetadata).length ? Buffer.byteLength(JSON.stringify(prefixMetadata)) : 0;
        const compact = compactTwins(message);
        const compactBytes = compact ? Buffer.byteLength(JSON.stringify([compact.digest, Object.keys(compact.twins)]))
          + compact.records.reduce((sum, record) => sum + record.buffer.length + 1 + Buffer.byteLength(JSON.stringify(record.metadata)), 0) : 0;
        const compactRawBytes = compact?.records.reduce((sum, record) => sum + record.rawLength, 0) ?? 0;
        staged.set(key, { metadata, projections, finalBytes, prefixMetadata, compact, compactBytes, compactRawBytes,
          predictionKey: retainedOrigin, priority: Math.max(priority, previous?.priority ?? 0),
          bytes: metadataBytes + prefixMetadataBytes + compactBytes + Object.keys(finalBytes).length + projectionKeys.reduce((sum, key) => sum + projections[key].length, 0),
          rawBytes: metadataBytes + projectionKeys.reduce((sum, key) => sum + message[key].byteLength, 0) + compactRawBytes });
      }
      const incomingOrigins = new Set([...staged].map(([key, entry]) => origin(key, entry)));
      const groups = new Map();
      let nextBytes = 0, nextCount = staged.size;
      for (const [key, entry] of entries) {
        if (staged.has(key)) continue;
        nextBytes += entry.bytes; nextCount++;
        const id = origin(key, entry), group = groups.get(id) ?? { keys: [], bytes: 0, priority: 0 };
        group.keys.push(key); group.bytes += entry.bytes; group.priority = Math.max(group.priority, entry.priority);
        groups.set(id, group);
      }
      // An intermediate own-member result may already be retained. Completing
      // its pair inherits interest expressed since that intermediate arrived.
      const originPriorities = new Map();
      for (const [key, entry] of staged) {
        const id = origin(key, entry);
        originPriorities.set(id, Math.max(originPriorities.get(id) ?? 0, entry.priority, groups.get(id)?.priority ?? 0));
      }
      for (const [key, entry] of staged) entry.priority = originPriorities.get(origin(key, entry));
      nextBytes += [...staged.values()].reduce((sum, entry) => sum + entry.bytes, 0);
      // Optional compact twins go before any play-v1 bytes: oldest retained
      // entries first, then the incoming ones. Planned here, applied on commit.
      const stripped = [];
      for (const [key, entry] of [...[...entries].filter(([key]) => !staged.has(key)), ...staged]) {
        if (nextBytes <= byteLimit) break;
        if (!entry.compact) continue;
        stripped.push([key, entry]); nextBytes -= entry.compactBytes;
        const group = staged.has(key) ? undefined : groups.get(origin(key, entry));
        if (group) group.bytes -= entry.compactBytes;
      }
      const effectivePriority = Math.min(...[...staged.values()].map(entry => entry.priority));
      const prepared = [...incomingOrigins].some(id => (groups.get(id)?.keys.length ?? 0)
        + [...staged].filter(([key, entry]) => origin(key, entry) === id).length >= 2);
      const victims = [...groups].filter(([id, group]) => !incomingOrigins.has(id)
        && (group.priority < effectivePriority || effectivePriority === 3 && group.priority === 3
          || prepared && group.priority === effectivePriority && group.keys.length === 1))
        .sort(([, a], [, b]) => a.priority - b.priority || a.keys.length - b.keys.length);
      const evicted = [];
      while (nextCount > limit || nextBytes > byteLimit) {
        const victim = victims.shift();
        if (!victim) { skipped++; return false; }
        evicted.push(...victim[1].keys); nextCount -= victim[1].keys.length; nextBytes -= victim[1].bytes;
      }
      for (const key of evicted) remove(key);
      for (const [key, entry] of stripped) {
        if (staged.has(key)) { stripCompact(entry); continue; }
        if (!entries.has(key)) continue;
        bytes -= entry.compactBytes; rawBytes -= entry.compactRawBytes; stripCompact(entry);
      }
      for (const [key, entry] of staged) {
        remove(key); entries.set(key, entry); bytes += entry.bytes; rawBytes += entry.rawBytes; admitted++;
      }
      return true;
    },
    touchPrediction(predictionKey) {
      // A cached Preview refreshes every member of its existing origin.
      if (typeof predictionKey !== 'string') return false;
      let touched = false;
      for (const [key, entry] of [...entries]) if (entry.predictionKey === predictionKey) {
        entry.priority = 3; entries.delete(key); entries.set(key, entry); touched = true;
      }
      return touched;
    },
    hasCompletePrediction(predictionKey, memberIds, sourceRevision) {
      if (typeof predictionKey !== 'string' || !Array.isArray(memberIds) || !memberIds.length
        || memberIds.some(id => typeof id !== 'string') || new Set(memberIds).size !== memberIds.length) return false;
      const signatures = new Map();
      for (const entry of entries.values()) {
        if (entry.predictionKey !== predictionKey || sourceRevision !== undefined && entry.metadata.sourceRevision !== sourceRevision) continue;
        const signature = JSON.stringify([entry.metadata.taskInputKey, entry.metadata.sourceRevision]);
        const members = signatures.get(signature) ?? new Set(); members.add(entry.metadata.memberId); signatures.set(signature, members);
      }
      return [...signatures.values()].some(members => memberIds.every(id => members.has(id)));
    },
    get(taskInputKey, memberId, revision) {
      const entry = entries.get(JSON.stringify([taskInputKey, memberId]));
      if (!entry || !Number.isSafeInteger(revision) || revision <= entry.metadata.sourceRevision) return undefined;
      const gzipJSONPrefixes = {}, value = { ...entry.metadata }, loaders = {};
      for (const key of projectionKeys) {
        const finalByte = entry.finalBytes[key];
        if (finalByte !== undefined) gzipJSONPrefixes[key] = Buffer.from(entry.projections[key]);
        loaders[key] = inflater(entry.projections[key], finalByte, !!entry.prefixMetadata[key]);
        Object.defineProperty(value, key, { enumerable: true, get: loaders[key].read });
      }
      const prefixMetadata = Object.fromEntries(Object.entries(entry.prefixMetadata).map(([key, metadata]) => [key, { ...metadata }]));
      if (entry.compact) {
        const records = new Map();
        for (const [key, record] of Object.entries(entry.compact.twins)) {
          gzipJSONPrefixes[key] = Buffer.from(record.buffer); prefixMetadata[key] = { ...record.metadata };
          if (!records.has(record)) records.set(record, inflater(record.buffer, record.finalByte, true));
          loaders[key] = records.get(record);
          Object.defineProperty(value, key, { enumerable: true, get: loaders[key].read });
        }
        value[PLAY_V2_DIGEST] = entry.compact.digest;
      }
      // Request handlers await this before reading a lazy projection.
      Object.defineProperty(value, 'loadPlayJSON', { value: key => loaders[key]?.load() ?? Promise.resolve(undefined) });
      if (Object.keys(gzipJSONPrefixes).length) value.gzipJSONPrefixes = gzipJSONPrefixes;
      if (Object.keys(prefixMetadata).length) value.gzipJSONPrefixMetadata = prefixMetadata;
      hits++;
      return value;
    },
    stripCompact(targetReduction = Infinity) {
      let freed = 0;
      for (const entry of entries.values()) {
        if (freed >= targetReduction) break;
        if (!entry.compact) continue;
        const delta = entry.compactBytes;
        bytes -= delta; rawBytes -= entry.compactRawBytes;
        stripCompact(entry);
        freed += delta;
      }
      return freed;
    },
    supersede(revision) {
      for (const [key, entry] of entries) if (entry.metadata.sourceRevision < revision - 1) remove(key);
    },
    clear() { entries.clear(); bytes = 0; rawBytes = 0; },
    getDiagnostics: () => ({ entries: entries.size, bytes, compressedBytes: bytes, rawBytes, encoding: 'gzip',
      limit, byteLimit, hits, admitted, skipped }),
  };
  return cache;
}
