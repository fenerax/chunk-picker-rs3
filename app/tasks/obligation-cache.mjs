// Boolean path mode invokes a shared (task, path) evaluator on misses only.
// Omitting it, or passing a non-boolean, preserves the zero-argument thunk API.
function computeValue(task, visiting, compute, copyOnMiss) {
  return typeof copyOnMiss === 'boolean'
    ? compute(task, copyOnMiss ? new Set(visiting) : visiting ?? new Set())
    : compute();
}

// Bounded shared string -> FNV-1a 32-bit hash cache so repeated evaluations
// do not re-hash the same 24k task keys on every pass.
const keyHashes = new Map(), keyHashRing = [];
let keyHashHead = 0;
function hashKey(key) {
  let hash = keyHashes.get(key);
  if (hash !== undefined) return hash;
  hash = 2166136261;
  for (let index = 0; index < key.length; index++) hash = Math.imul(hash ^ key.charCodeAt(index), 16777619);
  hash >>>= 0;
  if (keyHashes.size >= 32768) {
    keyHashes.delete(keyHashRing[keyHashHead]); keyHashRing[keyHashHead] = key;
    keyHashHead = (keyHashHead + 1) & 32767;
  } else keyHashRing.push(key);
  keyHashes.set(key, hash);
  return hash;
}

// A conservative fingerprint: collisions only decline a cache hit/publication.
// Every actual read/path intersection still intersects the corresponding bits.
export function createObligationCache({ enabled = true, maxEntries = 4096, hashBits = 256 } = {}) {
  if (![1, 2, 4, 8, 16, 32, 64, 128, 256].includes(hashBits)) throw new TypeError('Invalid footprint width.');
  const entries = new Map();
  // FIFO ring avoids rescanning deleted Map slots on every eviction.
  const entryKeys = [], entryLimit = Math.max(0, Math.floor(maxEntries));
  const bitMask = hashBits - 1, wordCount = Math.max(1, hashBits >>> 5);
  let active, entryHead = 0;
  function retain(task, value) {
    if (entryLimit <= 0) return;
    if (!entries.has(task)) {
      if (entries.size >= entryLimit) {
        entries.delete(entryKeys[entryHead]); entryKeys[entryHead] = task;
        entryHead = (entryHead + 1) % entryLimit;
      } else entryKeys.push(task);
    }
    entries.set(task, value);
  }
  function intersects(reads, path) {
    for (let i = 0; i < wordCount; i++) if (reads[i] & path[i]) return true;
    return false;
  }
  function mergeInto(target, source) {
    for (let i = 0; i < wordCount; i++) target[i] |= source[i];
  }
  return {
    clear() { entries.clear(); entryKeys.length = 0; entryHead = 0; },
    release() { entries.clear(); entryKeys.length = 0; entryHead = 0; },
    // Only for obligations whose sole path-dependent read is their own key.
    // Literal spatial/clue predicates have no recursive task dependencies.
    // Record that key in the enclosing proof even on a hit or cycle guard.
    evaluateLeaf(task, visiting, compute, copyOnMiss) {
      if (!enabled) return computeValue(task, visiting, compute, copyOnMiss);
      // A root hit needs no footprint merge. Recursive callers still record
      // the literal's exact cycle-guard read in their enclosing proof.
      if (active) {
        const bit = hashKey(task.key) & bitMask;
        active.reads[bit >>> 5] |= 1 << (bit & 31);
      }
      if (visiting?.has(task.key)) return computeValue(task, visiting, compute, copyOnMiss);
      const cached = entries.get(task);
      if (cached?.leaf) return cached.value;
      const value = computeValue(task, visiting, compute, copyOnMiss);
      if (entryLimit > 0) {
        const bit = hashKey(task.key) & bitMask;
        retain(task, { value, word: bit >>> 5, bitMask: 1 << (bit & 31), leaf: true });
      }
      return value;
    },
    evaluate(task, visiting, compute, copyOnMiss) {
      if (!enabled) return computeValue(task, visiting, compute, copyOnMiss);
      const hasPath = !!visiting?.size;
      let path;
      if (hasPath) {
        path = new Int32Array(wordCount);
        for (const key of visiting) {
          const bit = hashKey(key) & bitMask;
          path[bit >>> 5] |= 1 << (bit & 31);
        }
      }
      const cached = entries.get(task);
      if (cached) {
        const disjoint = !hasPath || (cached.leaf ? !(path[cached.word] & cached.bitMask) : !intersects(cached.reads, path));
        if (disjoint) {
          if (active) {
            if (cached.leaf) active.reads[cached.word] |= cached.bitMask;
            else mergeInto(active.reads, cached.reads);
          }
          return cached.value;
        }
      }
      const parent = active, reads = new Int32Array(wordCount);
      const bit = hashKey(task.key) & bitMask;
      reads[bit >>> 5] |= 1 << (bit & 31);
      const frame = { reads };
      active = frame;
      try {
        const value = computeValue(task, visiting, compute, copyOnMiss);
        if ((!hasPath || !intersects(reads, path)) && entryLimit > 0) retain(task, { value, reads });
        return value;
      } finally {
        active = parent;
        if (parent) mergeInto(parent.reads, reads);
      }
    },
  };
}
