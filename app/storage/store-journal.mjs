import { createHash } from 'node:crypto';

// Append-only save journal. state.json stays the last full checkpoint; each
// ordinary command appends one framed, checksummed patch bound to that
// checkpoint's exact bytes. Replay reproduces the bytes a full write would
// have published, so recovery never re-runs hooks, commands or randomness.
export const JOURNAL_FILE = 'state.journal';
export const JOURNAL_VERSION = 1;
const HEADER_LIMIT = 128;
// A commit frame is written with this final byte, synced, and only then
// terminated with a newline in place. Readers never trust a final frame that
// is still pending: its sync may yet fail and be rolled back.
const PENDING = 0x00, NEWLINE = 0x0a;

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const journalError = (message, cause) => Object.assign(new Error(`Save journal is unreadable: ${message} Restore from a retained backup or inspect the private data directory.`, cause ? { cause } : undefined), { code: 'STORE_JOURNAL_CORRUPT' });

// The header digest covers the magic, the length and the payload digest, so a
// damaged length cannot pass for a torn final append.
const headerLine = (length, digest) => `RJ1 ${length} ${digest}`;
const headerSum = (length, digest) => sha256(headerLine(length, digest)).slice(0, 16);
/** One record: `RJ1 <length> <sha256> <header digest>\n<payload>\n`, written
 * in one call. A pending frame ends with a NUL until its sync succeeds. */
export function frameRecord(payload, { pending = false } = {}) {
  const body = Buffer.from(payload), digest = sha256(body);
  return Buffer.concat([Buffer.from(`${headerLine(body.length, digest)} ${headerSum(body.length, digest)}\n`), body, Buffer.from([pending ? PENDING : NEWLINE])]);
}

const HEADER = /^RJ1 (\d{1,10}) ([a-f0-9]{64}) ([a-f0-9]{16})$/;
const PARTIAL_HEADER = /^(?:R(?:J(?:1(?: (?:\d{1,10}(?: (?:[a-f0-9]{0,63}|[a-f0-9]{64}(?: [a-f0-9]{0,16})?))?)?)?)?)?)?$/;
function validHeader(bytes) {
  const newline = bytes.subarray(0, HEADER_LIMIT).indexOf(NEWLINE);
  if (newline < 0) return undefined;
  const header = HEADER.exec(bytes.subarray(0, newline).toString('latin1'));
  if (!header || headerSum(Number(header[1]), header[2]) !== header[3]) return undefined;
  return { length: Number(header[1]), digest: header[2], start: newline + 1 };
}
// Payloads are JSON text and never contain a raw newline. A verified frame
// header after one inside a supposedly torn tail means a damaged frame hides
// later records.
function laterFrame(bytes) {
  for (let index = bytes.indexOf(NEWLINE); index >= 0; index = bytes.indexOf(NEWLINE, index + 1)) {
    if (validHeader(bytes.subarray(index + 1))) return true;
  }
  return false;
}
function trimZeros(bytes) {
  let end = bytes.length;
  while (end && bytes[end - 1] === 0) end--;
  return bytes.subarray(0, end);
}
/** Classify a journal. A torn final append (short write, unsynced extension or
 * zero fill) is recoverable; anything else fails closed. A final frame still
 * pending its sync is invisible unless `pending` (the exclusive writer's
 * recovery, when no live writer can roll it back) adopts it. */
export function parseJournal(bytes, { pending: adoptPending = false } = {}) {
  const records = [];
  let offset = 0;
  while (offset < bytes.length) {
    const rest = bytes.subarray(offset);
    const torn = (reason, tail = rest) => {
      if (laterFrame(tail)) throw journalError(`damaged record at byte ${offset} precedes later records.`);
      return { records, end: offset, torn: reason };
    };
    if (rest.every(byte => byte === 0)) return torn('zero-fill');
    const header = validHeader(rest);
    if (!header) {
      // A header cut short (possibly followed by an unsynced zero extension)
      // is torn. A complete header line that fails its digest is damage.
      const prefix = trimZeros(rest);
      if (prefix.length < HEADER_LIMIT && prefix.indexOf(NEWLINE) < 0 && PARTIAL_HEADER.test(prefix.toString('latin1'))) return torn('partial-header');
      throw journalError(`invalid record header at byte ${offset}.`);
    }
    const { length, digest, start } = header, finish = start + length + 1;
    if (finish > rest.length) return torn('incomplete-record', rest.subarray(start));
    const body = rest.subarray(start, start + length), terminator = rest[finish - 1];
    if (terminator !== NEWLINE && terminator !== PENDING) {
      throw journalError(`invalid record terminator at byte ${offset}.`);
    }
    if (sha256(body) !== digest) {
      // A published (newline-terminated) frame already passed sync; a checksum
      // mismatch there is corruption, not a torn append. Only an unsynced
      // pending (NUL-terminated) final frame can have a torn payload.
      if (finish === rest.length && terminator === PENDING) return torn('checksum', rest.subarray(start));
      throw journalError(`record checksum mismatch at byte ${offset}.`);
    }
    // A pending frame followed by more bytes was terminated before the next
    // append began; only the crash lost its newline.
    const isPending = terminator === PENDING && finish === rest.length;
    if (isPending && !adoptPending) return { records, end: offset, torn: 'pending' };
    let payload;
    try { payload = JSON.parse(body.toString('utf8')); }
    catch (error) { throw journalError(`record at byte ${offset} is not JSON.`, error); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw journalError(`record at byte ${offset} is not an object.`);
    records.push({ payload, start: offset, end: offset + finish, ...(isPending ? { pending: true } : {}) });
    offset += finish;
  }
  return { records, end: offset, torn: undefined };
}

// A document is held as raw JSON parts whose join is byte-identical to
// JSON.stringify(document) + '\n'. Members are kept per entry so ordinary
// commands journal only the members they changed.
const MEMBERS = null;
export function documentParts(document, stateRaw = (key, value) => JSON.stringify(value)) {
  const top = [], state = [];
  let members;
  for (const [key, value] of Object.entries(document)) {
    if (key === 'state' && value && typeof value === 'object' && !Array.isArray(value)) { top.push([key, MEMBERS]); continue; }
    const raw = JSON.stringify(value);
    if (raw !== undefined) top.push([key, raw]);
  }
  const body = document.state;
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    for (const [key, value] of Object.entries(body)) {
      if (key === 'members' && Array.isArray(value)) {
        members = value.map(member => JSON.stringify(member) ?? 'null');
        state.push([key, MEMBERS]);
        continue;
      }
      const raw = stateRaw(key, value);
      if (raw !== undefined) state.push([key, raw]);
    }
  }
  return { top, state, members };
}
export function assembleParts({ top, state, members }) {
  const memberJSON = members && `[${members.join(',')}]`;
  const stateJSON = `{${state.map(([key, raw]) => `${JSON.stringify(key)}:${raw ?? memberJSON}`).join(',')}}`;
  return `{${top.map(([key, raw]) => `${JSON.stringify(key)}:${raw ?? stateJSON}`).join(',')}}\n`;
}
export function partsRevision(parts) {
  const raw = parts.state.find(([key]) => key === 'revision')?.[1];
  const revision = raw === undefined || raw === null ? undefined : JSON.parse(raw);
  return Number.isSafeInteger(revision) ? revision : undefined;
}
export function partsLength(parts) {
  // Must equal assembleParts(parts).length without building the string.
  const entries = rows => rows.reduce((sum, [key]) => sum + JSON.stringify(key).length + 1, 0) + Math.max(rows.length - 1, 0) + 2;
  let length = entries(parts.top) + 1;
  for (const [, raw] of parts.top) if (raw !== null) length += raw.length;
  if (parts.top.some(([, raw]) => raw === null)) {
    length += entries(parts.state);
    for (const [, raw] of parts.state) if (raw !== null) length += raw.length;
    if (parts.members) length += 2 + Math.max(parts.members.length - 1, 0) + parts.members.reduce((sum, raw) => sum + raw.length, 0);
  }
  return length;
}

const sameKeys = (a, b) => a.length === b.length && a.every(([key], index) => key === b[index][0]);
function appendedElements(previous, next) {
  // A JSON array whose prefix is unchanged: '[a,b]' -> '[a,b,c,d]'.
  if (previous[0] !== '[' || next[0] !== '[' || next.length <= previous.length) return undefined;
  if (previous === '[]') return next;
  if (next[previous.length - 1] !== ',' || !next.startsWith(previous.slice(0, -1))) return undefined;
  return `[${next.slice(previous.length)}`;
}
/** Ops as raw JSON text. Values embed verbatim, so replay re-serializes the
 * parsed value to the identical canonical bytes. */
export function diffParts(previous, next) {
  const ops = [];
  if (!sameKeys(previous.top, next.top)) ops.push(`["K",${JSON.stringify(next.top.map(([key]) => key))}]`);
  const priorTop = new Map(previous.top);
  for (const [key, raw] of next.top) {
    if (raw === null && priorTop.get(key) === null) continue;
    if (raw === null || priorTop.get(key) === null) return undefined; // state shape changed
    if (priorTop.get(key) !== raw) ops.push(`["t",${JSON.stringify(key)},${raw}]`);
  }
  if (!next.top.some(([, raw]) => raw === null)) return ops;
  if (!sameKeys(previous.state, next.state)) ops.push(`["k",${JSON.stringify(next.state.map(([key]) => key))}]`);
  const priorState = new Map(previous.state);
  for (const [key, raw] of next.state) {
    const prior = priorState.get(key);
    if (raw === null) {
      if (prior !== null || !previous.members) return undefined;
      if (next.members.length !== previous.members.length) ops.push(`["n",${next.members.length}]`);
      next.members.forEach((member, index) => { if (previous.members[index] !== member) ops.push(`["m",${index},${member}]`); });
      continue;
    }
    if (prior === null) return undefined;
    if (prior === raw) continue;
    const appended = prior === undefined ? undefined : appendedElements(prior, raw);
    ops.push(appended ? `["a",${JSON.stringify(key)},${appended}]` : `["s",${JSON.stringify(key)},${raw}]`);
  }
  return ops;
}
export function applyOps(parts, ops) {
  let top = parts.top.map(row => [...row]), state = parts.state.map(row => [...row]), members = parts.members && [...parts.members];
  const reorder = (rows, keys) => {
    if (!Array.isArray(keys) || keys.some(key => typeof key !== 'string') || new Set(keys).size !== keys.length) throw journalError('invalid key order.');
    const prior = new Map(rows);
    return keys.map(key => [key, prior.has(key) ? prior.get(key) : undefined]);
  };
  const set = (rows, key, value) => {
    const row = rows.find(([name]) => name === key);
    if (!row || row[1] === null) throw journalError('patch targets an unknown field.');
    row[1] = JSON.stringify(value);
  };
  for (const op of ops) {
    if (!Array.isArray(op)) throw journalError('invalid patch operation.');
    const [kind, key, value] = op;
    if (kind === 'K') top = reorder(top, key);
    else if (kind === 'k') state = reorder(state, key);
    else if (kind === 't') set(top, key, value);
    else if (kind === 's') set(state, key, value);
    else if (kind === 'a') {
      const row = state.find(([name]) => name === key);
      if (!row || typeof row[1] !== 'string' || row[1][0] !== '[' || !Array.isArray(value) || !value.length) throw journalError('invalid array append.');
      const suffix = JSON.stringify(value);
      row[1] = row[1] === '[]' ? suffix : `${row[1].slice(0, -1)},${suffix.slice(1)}`;
    } else if (kind === 'n') {
      if (!members || !Number.isSafeInteger(key) || key < 0) throw journalError('invalid member count.');
      members.length = key;
    } else if (kind === 'm') {
      if (!members || !Number.isSafeInteger(key) || key < 0 || key >= members.length) throw journalError('invalid member patch.');
      members[key] = JSON.stringify(value) ?? 'null';
    } else throw journalError('unknown patch operation.');
  }
  // Keys introduced by a reorder must be set by the same patch; members keep
  // their marker only while the state row still exists.
  if (top.some(([, raw]) => raw === undefined) || state.some(([, raw]) => raw === undefined)
    || members && Array.from(members).some(raw => raw === undefined)) throw journalError('patch leaves a field unset.');
  if (!state.some(([key, raw]) => key === 'members' && raw === null)) members = undefined;
  return { top, state, members };
}
