import { createHash } from 'node:crypto';

// Append-only save journal. state.json stays the last full checkpoint; each
// ordinary command appends one framed, checksummed patch bound to that
// checkpoint's exact bytes. Replay reproduces the bytes a full write would
// have published, so recovery never re-runs hooks, commands or randomness.
export const JOURNAL_FILE = 'state.journal';
export const JOURNAL_VERSION = 1;
const MAGIC = 'RJ1 ';
const HEADER_LIMIT = 96;

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const journalError = (message, cause) => Object.assign(new Error(`Save journal is unreadable: ${message} Restore from a retained backup or inspect the private data directory.`, cause ? { cause } : undefined), { code: 'STORE_JOURNAL_CORRUPT' });

/** One record: `RJ1 <payload bytes> <sha256>\n<payload>\n`, written in one call. */
export function frameRecord(payload) {
  const body = Buffer.from(payload);
  return Buffer.concat([Buffer.from(`${MAGIC}${body.length} ${sha256(body)}\n`), body, Buffer.from('\n')]);
}

const HEADER = /^RJ1 (\d{1,10}) ([a-f0-9]{64})$/;
const PARTIAL_HEADER = /^(?:R(?:J(?:1(?: (?:\d{1,10}(?: [a-f0-9]{0,64})?)?)?)?)?)?$/;
/** Classify a journal. A torn final append (short write, unsynced extension or
 * zero fill) is recoverable; anything else fails closed. */
export function parseJournal(bytes) {
  const records = [];
  let offset = 0;
  while (offset < bytes.length) {
    const rest = bytes.subarray(offset);
    const torn = reason => ({ records, end: offset, torn: reason });
    if (rest.every(byte => byte === 0)) return torn('zero-fill');
    const newline = rest.subarray(0, HEADER_LIMIT).indexOf(0x0a);
    if (newline < 0) {
      if (rest.length < HEADER_LIMIT && PARTIAL_HEADER.test(rest.toString('latin1'))) return torn('partial-header');
      throw journalError(`invalid record header at byte ${offset}.`);
    }
    const header = HEADER.exec(rest.subarray(0, newline).toString('latin1'));
    if (!header) throw journalError(`invalid record header at byte ${offset}.`);
    const length = Number(header[1]), start = newline + 1, finish = start + length + 1;
    if (finish > rest.length) return torn('incomplete-record');
    const body = rest.subarray(start, start + length);
    if (rest[finish - 1] !== 0x0a || sha256(body) !== header[2]) {
      // Only the final append can be torn. A damaged earlier record is not.
      if (finish === rest.length) return torn('checksum');
      throw journalError(`record checksum mismatch at byte ${offset}.`);
    }
    let payload;
    try { payload = JSON.parse(body.toString('utf8')); }
    catch (error) { throw journalError(`record at byte ${offset} is not JSON.`, error); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw journalError(`record at byte ${offset} is not an object.`);
    records.push({ payload, start: offset, end: offset + finish });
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
