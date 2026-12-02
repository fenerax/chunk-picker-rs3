// Pure-JavaScript gzip prefixes for task workers. A worker may be terminated at
// any instant, and terminating it while a native zlib handle initializes aborts
// the whole process (tests/worker-native-zlib.test.mjs). This encoder allocates
// no native handle: it writes a gzip header and one fixed-Huffman deflate block
// with greedy LZ77 matches, then a sync flush (an empty stored block), leaving
// the stream open at a byte boundary with no trailer. HTTP completes it with a
// raw deflate suffix and an 8-byte trailer from `gzipPrefixMetadata`.
import { crc32 } from 'node:zlib';

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DISTANCE_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DISTANCE_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const WINDOW = 32768, MIN_MATCH = 3, MAX_MATCH = 258, HASH_BITS = 15, HASH_SIZE = 1 << HASH_BITS, MAX_CHAIN = 48, GOOD_MATCH = 64;
const HEADER = [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff];
// The empty stored block of a sync flush, after its 3 header bits and padding.
const SYNC_FLUSH = [0, 0, 0xff, 0xff];

const reverse = (code, length) => { let out = 0; for (let bit = 0; bit < length; bit++) { out = out << 1 | code & 1; code >>>= 1; } return out; };
// Fixed literal/length codes (RFC 1951 3.2.6), stored bit-reversed so they can
// be written LSB-first with the rest of the stream.
const LITERAL_CODES = new Uint16Array(288), LITERAL_LENGTHS = new Uint8Array(288);
for (let symbol = 0; symbol < 288; symbol++) {
  const [length, code] = symbol < 144 ? [8, 0x30 + symbol] : symbol < 256 ? [9, 0x190 + symbol - 144]
    : symbol < 280 ? [7, symbol - 256] : [8, 0xc0 + symbol - 280];
  LITERAL_CODES[symbol] = reverse(code, length); LITERAL_LENGTHS[symbol] = length;
}
const DISTANCE_CODES = Uint8Array.from({ length: 30 }, (_, symbol) => reverse(symbol, 5));
// Lookup tables from a match length (3-258) or distance (1-32768) to its symbol.
const LENGTH_SYMBOL = new Uint8Array(MAX_MATCH + 1);
for (let index = 0; index < LENGTH_BASE.length; index++) {
  const end = index + 1 < LENGTH_BASE.length ? LENGTH_BASE[index + 1] : MAX_MATCH + 1;
  for (let length = LENGTH_BASE[index]; length < end; length++) LENGTH_SYMBOL[length] = index;
}
LENGTH_SYMBOL[MAX_MATCH] = 28;
const distanceSymbol = distance => {
  let low = 0, high = DISTANCE_BASE.length - 1;
  while (low < high) { const middle = (low + high + 1) >> 1; if (DISTANCE_BASE[middle] <= distance) low = middle; else high = middle - 1; }
  return low;
};

/** Gzip header plus one flushed, non-final deflate block of `raw`. The result
 * inflates to `raw` with Z_SYNC_FLUSH and accepts a raw deflate continuation. */
export function gzipPrefix(raw) {
  const input = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  const length = input.length;
  // Worst case: 9 bits per literal, plus header, block marks and flush.
  const out = new Uint8Array(HEADER.length + Math.ceil(length * 9 / 8) + 16);
  out.set(HEADER);
  let position = HEADER.length, bits = 0, count = 0;
  const write = (value, width) => {
    bits |= value << count; count += width;
    while (count >= 8) { out[position++] = bits & 0xff; bits >>>= 8; count -= 8; }
  };
  write(0, 1); write(1, 2); // BFINAL=0, BTYPE=01 (fixed Huffman)
  const head = new Int32Array(HASH_SIZE).fill(-1), previous = new Int32Array(WINDOW);
  const hash = at => ((input[at] << 10) ^ (input[at + 1] << 5) ^ input[at + 2]) & (HASH_SIZE - 1);
  const insert = at => { if (at + MIN_MATCH <= length) { const key = hash(at); previous[at & (WINDOW - 1)] = head[key]; head[key] = at; } };
  let at = 0;
  while (at < length) {
    let bestLength = 0, bestDistance = 0;
    if (at + MIN_MATCH <= length) {
      const limit = Math.min(MAX_MATCH, length - at);
      let candidate = head[hash(at)], chain = MAX_CHAIN;
      while (candidate >= 0 && at - candidate <= WINDOW && chain-- > 0) {
        if (input[candidate + bestLength] === input[at + bestLength] && input[candidate] === input[at]) {
          let matched = 0;
          while (matched < limit && input[candidate + matched] === input[at + matched]) matched++;
          if (matched > bestLength) { bestLength = matched; bestDistance = at - candidate; if (matched >= limit || matched >= GOOD_MATCH) break; }
        }
        candidate = previous[candidate & (WINDOW - 1)];
      }
    }
    if (bestLength >= MIN_MATCH) {
      const lengthIndex = LENGTH_SYMBOL[bestLength], symbol = 257 + lengthIndex;
      write(LITERAL_CODES[symbol], LITERAL_LENGTHS[symbol]);
      if (LENGTH_EXTRA[lengthIndex]) write(bestLength - LENGTH_BASE[lengthIndex], LENGTH_EXTRA[lengthIndex]);
      const distanceIndex = distanceSymbol(bestDistance);
      write(DISTANCE_CODES[distanceIndex], 5);
      if (DISTANCE_EXTRA[distanceIndex]) write(bestDistance - DISTANCE_BASE[distanceIndex], DISTANCE_EXTRA[distanceIndex]);
      for (const end = at + bestLength; at < end; at++) insert(at);
    } else {
      write(LITERAL_CODES[input[at]], LITERAL_LENGTHS[input[at]]);
      insert(at++);
    }
  }
  write(LITERAL_CODES[256], LITERAL_LENGTHS[256]); // end of block
  write(0, 1); write(0, 2); // BFINAL=0, BTYPE=00 (stored), then byte-align
  if (count) { out[position++] = bits & 0xff; bits = 0; count = 0; }
  out.set(SYNC_FLUSH, position); position += SYNC_FLUSH.length;
  return out.subarray(0, position);
}

/** Trailer inputs for a prefix of `raw`: its CRC-32 and byte length. */
export const gzipPrefixMetadata = raw => ({ crc32: crc32(raw), rawLength: raw.length });

/** A JSON object's bytes without the final `}` as a gzip prefix, ready for a
 * response to append `,suffix}`. Returns undefined for any other value. */
export function gzipJSONObjectPrefix(raw) {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (!bytes.length || bytes[bytes.length - 1] !== 125) return undefined;
  const prefix = bytes.subarray(0, -1);
  return { prefix: gzipPrefix(prefix), metadata: gzipPrefixMetadata(prefix) };
}
