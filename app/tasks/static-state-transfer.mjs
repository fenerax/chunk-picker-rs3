// Static-field delta for json-shared-v1 calculator state.
//
// Registries, task catalogues and migration archives dominate a save, but a
// command rarely replaces them. The store gives each immutable static field
// value an opaque token (a per-store random nonce plus a counter) and sends a
// small delta document whose static keys hold the placeholder 0, next to the
// complete stateJSON bytes. A calculator that still holds a value registered
// under every token, for the same picker, rebuilds the state from the delta and
// its own resident values; key order and content match the full document.
// Any miss, malformed delta or size mismatch parses the full stateJSON instead.
//
// Trust boundary: tokens, delta and stateJSON come from one captured store input
// on the trusted main thread. The byte identity check below guards transport
// and bookkeeping errors, not a hostile sender.
export const STATIC_STATE_FIELDS = Object.freeze(['tasks', 'identityRegistry', 'legacy', 'provenance']);
const staticKeys = new Set(STATIC_STATE_FIELDS);
const TOKEN = /^[a-f0-9]{32}:[1-9][0-9]{0,15}$/;
// Each placeholder is the single byte "0".
const PLACEHOLDER_BYTES = 1;

// Store side: build the delta from the same field encoder as stateJSON.
// `fieldJSON(key, value)` returns the exact field text (or undefined to omit);
// `tokenFor(value)` and `bytesFor(value, json)` are memoized by value identity.
export function staticStateTransfer(state, { fieldJSON, tokenFor, bytesFor }) {
  const parts = ['{'], fields = [];
  let first = true;
  for (const [key, value] of Object.entries(state)) {
    const json = fieldJSON(key, value);
    if (json === undefined) continue;
    if (!first) parts.push(',');
    first = false;
    parts.push(JSON.stringify(key), ':');
    if (staticKeys.has(key) && value !== null && typeof value === 'object') {
      fields.push(Object.freeze([key, tokenFor(value), bytesFor(value, json)]));
      parts.push('0');
    } else parts.push(json);
  }
  if (!fields.length) return undefined;
  parts.push('}');
  const delta = new SharedArrayBuffer(parts.reduce((size, part) => size + Buffer.byteLength(part), 0));
  const bytes = Buffer.from(delta);
  let offset = 0;
  for (const part of parts) offset += bytes.write(part, offset);
  return Object.freeze({ delta, fields: Object.freeze(fields) });
}

// Calculator side. Structural errors are invalid control metadata; a
// consistent-looking transfer that cannot be proven falls back to full bytes.
export function createStaticStateResolver() {
  const registered = new WeakMap();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  function validate(transfer, stateJSONBytes) {
    if (!transfer || typeof transfer !== 'object' || Array.isArray(transfer)
      || Object.keys(transfer).some(key => key !== 'delta' && key !== 'fields')
      || !(transfer.delta instanceof SharedArrayBuffer) || transfer.delta.byteLength < 2
      || !Array.isArray(transfer.fields) || transfer.fields.length < 1 || transfer.fields.length > STATIC_STATE_FIELDS.length
      || !transfer.fields.every(field => Array.isArray(field) && field.length === 3 && staticKeys.has(field[0])
        && typeof field[1] === 'string' && TOKEN.test(field[1]) && Number.isSafeInteger(field[2]) && field[2] > 0)
      || new Set(transfer.fields.map(field => field[0])).size !== transfer.fields.length) throw new TypeError('Worker static state transfer is invalid.');
    const total = transfer.fields.reduce((sum, field) => sum + field[2] - PLACEHOLDER_BYTES, transfer.delta.byteLength);
    return total === stateJSONBytes ? transfer : undefined;
  }
  function resolve(transfer, candidates) {
    const values = [];
    for (const [key, token, bytes] of transfer.fields) {
      let found;
      for (const candidate of candidates) {
        const value = Object.hasOwn(candidate, key) ? candidate[key] : undefined;
        const known = value !== null && typeof value === 'object' ? registered.get(value) : undefined;
        if (known && known.token === token && known.bytes === bytes) { found = value; break; }
      }
      if (!found) return;
      values.push(found);
    }
    let state;
    try { state = JSON.parse(decoder.decode(transfer.delta)); } catch { return; }
    if (!state || typeof state !== 'object' || Array.isArray(state)) return;
    for (const [key] of transfer.fields) if (!Object.hasOwn(state, key) || state[key] !== 0) return;
    // Assignment keeps each key at its document position.
    transfer.fields.forEach(([key], index) => { state[key] = values[index]; });
    return state;
  }
  function remember(state, transfer) {
    let deltaState;
    try { deltaState = JSON.parse(decoder.decode(transfer.delta)); } catch { return false; }
    if (!deltaState || typeof deltaState !== 'object' || Array.isArray(deltaState)) return false;
    const stateKeys = Object.keys(state), deltaKeys = Object.keys(deltaState);
    if (stateKeys.length !== deltaKeys.length || stateKeys.some((key, index) => key !== deltaKeys[index])) return false;
    const bindings = new Map();
    for (const [key, token, bytes] of transfer.fields) {
      if (!Object.hasOwn(deltaState, key) || deltaState[key] !== 0) return false;
      const value = Object.hasOwn(state, key) ? state[key] : undefined;
      if (value === null || typeof value !== 'object') return false;
      if (Buffer.byteLength(JSON.stringify(value)) !== bytes) return false;
      bindings.set(key, { value, token, bytes });
    }
    for (const key of stateKeys) {
      if (bindings.has(key)) continue;
      if (JSON.stringify(deltaState[key]) !== JSON.stringify(state[key])) return false;
    }
    for (const { value, token, bytes } of bindings.values()) {
      if (!registered.has(value)) registered.set(value, Object.freeze({ token, bytes }));
    }
    return true;
  }
  const has = value => value !== null && typeof value === 'object' && registered.has(value);
  return Object.freeze({ validate, resolve, remember, has });
}
