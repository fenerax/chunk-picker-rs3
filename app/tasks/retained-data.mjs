import { identityRetentionRoots, isIdentityDictionary } from './identity-dictionary.mjs';
import { residentBase } from '../core/resident-copy.mjs';
import { OWNED_BASE_FORMAT } from '../storage/owned-base-schema.mjs';

// Conservative data-graph charge, never a heap subtraction. Explicit roots
// must include closure-owned data; functions themselves receive fixed slack.
// A fresh walk deduplicates object identities and complete backing allocations.
export function retainedDataBytes(roots) {
  return Math.ceil(rawRetainedDataBytes(roots) / 8) * 8;
}
function rawRetainedDataBytes(roots) {
  const seen = new WeakSet();
  let bytes = 0;
  function visit(value) {
    const type = typeof value;
    if (type === 'string') { bytes += 32 + 2 * value.length; return; }
    if (value === null || (type !== 'object' && type !== 'function')) return;
    if (seen.has(value)) return;
    seen.add(value);
    // A resident state retains its complete verified base through a WeakMap,
    // even when its visible task/dictionary delta hides most of that base.
    const base = residentBase(value);
    if (base) visit(base);
    if (type === 'function') { bytes += 256; return; }
    if (Array.isArray(value)) {
      const len = value.length;
      bytes += 64 + len * 16;
      for (let i = 0; i < len; i++) {
        const child = value[i];
        const ct = typeof child;
        if (ct === 'string') bytes += 32 + 2 * child.length;
        else if (child !== null && (ct === 'object' || ct === 'function')) {
          if (!seen.has(child)) visit(child);
        }
      }
      return;
    }
    if (isIdentityDictionary(value)) {
      bytes += 256;
      visit(identityRetentionRoots(value));
      return;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) { bytes += 64 + value.byteLength; return; }
      if (ArrayBuffer.isView(value)) { bytes += 128; visit(value.buffer); return; }
      if (value instanceof Map || value instanceof Set) {
        bytes += 128 + value.size * 64;
        if (value instanceof Map) for (const [key, child] of value) {
          if (typeof key === 'string') bytes += 32 + 2 * key.length;
          else visit(key);
          const ct = typeof child;
          if (ct === 'string') bytes += 32 + 2 * child.length;
          else if (child !== null && (ct === 'object' || ct === 'function')) {
            if (!seen.has(child)) visit(child);
          }
        }
        else for (const child of value) {
          const ct = typeof child;
          if (ct === 'string') bytes += 32 + 2 * child.length;
          else if (child !== null && (ct === 'object' || ct === 'function')) {
            if (!seen.has(child)) visit(child);
          }
        }
        return;
      }
    }
    bytes += 64;
    if (Object.hasOwn(value, 'baseFormat') && Object.getOwnPropertyDescriptor(value, 'baseFormat')?.value === OWNED_BASE_FORMAT) {
      const tasks = Object.getOwnPropertyDescriptor(value, 'tasks')?.value;
      if (Array.isArray(tasks)) {
        // Reserve the resident-copy taskBases Map, including its keys, whether
        // already built or still lazy. Row payloads are visited through tasks.
        bytes += 128 + tasks.length * 64;
        for (let i = 0; i < tasks.length; i++) {
          const id = tasks[i].id;
          if (typeof id === 'string') bytes += 32 + 2 * id.length;
          else visit(id);
        }
      }
    }
    const names = Object.getOwnPropertyNames(value);
    for (let i = 0; i < names.length; i++) {
      const key = names[i];
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      bytes += 64 + 2 * key.length;
      if ('value' in descriptor) {
        const child = descriptor.value;
        const ct = typeof child;
        if (ct === 'string') bytes += 32 + 2 * child.length;
        else if (child !== null && (ct === 'object' || ct === 'function')) {
          if (!seen.has(child)) visit(child);
        }
      } else { visit(descriptor.get); visit(descriptor.set); }
    }
    const symbols = Object.getOwnPropertySymbols(value);
    for (let i = 0; i < symbols.length; i++) {
      const key = symbols[i];
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      bytes += 32;
      if ('value' in descriptor) visit(descriptor.value);
      else { visit(descriptor.get); visit(descriptor.set); }
    }
  }
  for (const root of roots) visit(root);
  return bytes;
}

// A plain data root (a parsed calculator state) whose properties are ordinary
// values. Anything with hidden retention or accessors takes the full walk.
function plainDataRoot(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype
    || residentBase(value) || isIdentityDictionary(value) || Object.getOwnPropertySymbols(value).length) return;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.hasOwn(descriptors, 'baseFormat')) return;
  for (const key in descriptors) if (!('value' in descriptors[key])) return;
  return descriptors;
}
// Root charge with per-child memoized subtree walks. Consecutive revisions
// share their unchanged static field objects, so only changed fields are
// walked again. Each child is charged as if no other child shared its
// objects: equal to one fresh walk when children are disjoint (JSON-derived
// inputs), and an over-charge, never an under-charge, when they overlap.
function memoizedRootBytes(state, children, isImmutableChild) {
  const descriptors = plainDataRoot(state);
  if (!descriptors) return retainedDataBytes([state]);
  let bytes = 64;
  for (const key in descriptors) {
    const child = descriptors[key].value, type = typeof child;
    bytes += 64 + 2 * key.length;
    if (type === 'string') bytes += 32 + 2 * child.length;
    else if (child !== null && (type === 'object' || type === 'function')) {
      if (isImmutableChild?.(child)) {
        let cost = children.get(child);
        if (cost === undefined) { cost = rawRetainedDataBytes([child]); children.set(child, cost); }
        bytes += cost;
      } else {
        bytes += rawRetainedDataBytes([child]);
      }
    }
  }
  return Math.ceil(bytes / 8) * 8;
}

export function createStateSnapshotCache({ maxEntries = 2, maxBytes = null, onEvict = () => {}, isImmutableChild } = {}) {
  if (![maxEntries, maxBytes].every(n => n === null || Number.isSafeInteger(n) && n >= 0)) throw new TypeError('Invalid state input cap.');
  const byteCeiling = maxBytes ?? Infinity, entryCeiling = maxEntries ?? Infinity;
  // Cross-root child memoization applies only to children the caller establishes
  // are immutable; arbitrary mutable children are walked fresh on each new root.
  const rows = new Map(), sizes = new WeakMap(), children = new WeakMap();
  let bytes = 0;
  function remove(key, notify = true) {
    const row = rows.get(key); if (!row) return;
    rows.delete(key); bytes -= row.bytes; if (notify) onEvict(key);
  }
  return Object.freeze({
    get(key) { const row = rows.get(key); if (row) { rows.delete(key); rows.set(key, row); } return row?.state; },
    set(key, state) {
      remove(key, false);
      let cost = sizes.get(state);
      if (cost === undefined) { cost = isImmutableChild ? memoizedRootBytes(state, children, isImmutableChild) : retainedDataBytes([state]); sizes.set(state, cost); }
      cost += retainedDataBytes([key]) + 256;
      if (!entryCeiling || cost > byteCeiling) { onEvict(key); return; }
      while (rows.size >= entryCeiling || bytes + cost > byteCeiling) remove(rows.keys().next().value);
      rows.set(key, { state, bytes: cost }); bytes += cost;
    },
    get size() { return rows.size; }, get bytes() { return bytes; },
    // Read-only listing; it does not refresh recency.
    entries: () => [...rows].map(([key, row]) => [key, row.state]),
    clear() { for (const key of rows.keys()) remove(key); },
    retentionRoots: () => [...rows].flatMap(([key, row]) => [key, row.state]),
    retentionLedger() {
      if (rows.size > entryCeiling || bytes > byteCeiling) throw new Error('State input retention cap exceeded.');
      return { owner: 'stateSnapshots', complete: maxBytes !== null && maxEntries !== null, dimensions: [
        { unit: 'entries', used: rows.size, cap: maxEntries, enforced: maxEntries !== null },
        { unit: 'chargeBytes', used: bytes, cap: maxBytes, enforced: maxBytes !== null }],
      accounting: 'Conservative input graph bytes, including resident identity payloads and keys. Each input is charged independently, never converted to V8 heap bytes.' };
    },
  });
}

// The two input caches have independent admission limits, but may retain the
// same base. Their union owns the additive charge; individual rows are subsets.
export function stateInputRetentionLedger(caches) {
  const ledgers = caches.map(cache => cache.retentionLedger());
  const dimension = (row, unit) => row.dimensions.find(d => d.unit === unit);
  const cap = unit => ledgers.every(row => dimension(row, unit).enforced)
    ? ledgers.reduce((sum, row) => sum + dimension(row, unit).cap, 0) : null;
  const entries = caches.reduce((sum, cache) => sum + cache.size, 0);
  const used = retainedDataBytes(caches.flatMap(cache => cache.retentionRoots())) + entries * 256;
  const maxBytes = cap('chargeBytes'), maxEntries = cap('entries');
  if (maxBytes !== null && used > maxBytes || maxEntries !== null && entries > maxEntries) throw new Error('Input union cap exceeded.');
  return { owner: 'stateSnapshots', complete: maxBytes !== null && maxEntries !== null,
    dimensions: [{ unit: 'entries', used: entries, cap: maxEntries, enforced: maxEntries !== null },
      { unit: 'chargeBytes', used, cap: maxBytes, enforced: maxBytes !== null }],
    accounting: 'Union of snapshot and installed-base roots, including residentBases and reserved taskBases indexes. Shared bases are charged once; both cache ledgers are subsets. Admission caps independently bound the union.' };
}
