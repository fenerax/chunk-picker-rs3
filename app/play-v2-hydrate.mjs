// Shared, dependency-free play-v2 codec definitions and the browser hydrator.
// play-v2 ships only per-revision facts against a static task catalogue that
// the browser fetches once per catalogue digest. Hydration rebuilds the exact
// play-v1 value, field for field and in play-v1 key order; any row the codec
// cannot describe exactly travels inline as its original play-v1 row.

export const PLAY_V2_VIEW = 'play-v2';
export const TASK_CATALOGUE_FORMAT = 'task-catalogue-v1';
export const TASK_CATALOGUE_SCHEMA = 1;
export const PRESENTATION_REFS = 'refs-v1';

// projectPlayTask's exact key order: facts, display fields, then derived rows.
export const ROW_KEYS = Object.freeze(['id', 'label', 'category', 'status', 'hidden', 'obligation', 'aliases', 'completionGroup', 'completionIds',
  'level', 'primary', 'generated', 'equipmentName', 'item', 'rawLabel', 'wiki', 'skillRequirements', 'blockers', 'description']);
// Static per-task fields shipped once in the catalogue. Status, hidden,
// obligation and blockers are per-revision facts and have no template.
// Evaluated rows do not carry catalogue aliases, so a template for them would
// cost a third of the catalogue and an "absent" override on every row; any
// row that does carry aliases encodes them as a sparse override instead.
export const TEMPLATE_KEYS = Object.freeze(['label', 'category', 'completionGroup', 'completionIds', 'level', 'primary', 'generated',
  'equipmentName', 'item', 'rawLabel', 'wiki', 'skillRequirements', 'description']);
// play-v1 omits these from hidden rows unless a planning view retains them.
export const HIDDEN_OMITS = new Set(['level', 'primary', 'generated', 'equipmentName', 'item', 'rawLabel', 'wiki', 'skillRequirements', 'blockers', 'description']);
export const ROW_KEY_ORDER = new Map(ROW_KEYS.map((key, index) => [key, index]));
const HIDDEN_KEY = ROW_KEY_ORDER.get('hidden');
export const CODE_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
// Code character (by char code) -> local table position; -1 when unknown.
const CODE_INDEX = new Int8Array(128).fill(-1);
for (let index = 0; index < CODE_ALPHABET.length; index++) CODE_INDEX[CODE_ALPHABET.charCodeAt(index)] = index;
const DOT = 46, DASH = 45;
export const BASELINE = Symbol('baseline');
export const ABSENT = Symbol('absent');
// Row runs: [start, count] pairs. Nonnegative starts are catalogue indices.
export const INLINE_RUN = -1;
export const NULL_RUN = -2;
// Protocol bounds, checked before any allocation they would size. Real task
// lists and catalogues hold tens of thousands of rows; these leave headroom.
export const MAX_PLAY_V2_ROWS = 1 << 20;
export const MAX_CATALOGUE_ROWS = 1 << 20;

const fail = message => { throw Object.assign(new TypeError(`play-v2: ${message}`), { code: 'PLAY_V2_INVALID' }); };
const own = Object.prototype.hasOwnProperty;
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const stringArray = value => Array.isArray(value) && value.every(item => typeof item === 'string');
const text = value => typeof value === 'string' || value === null;
const flag = value => typeof value === 'boolean';

/** The JSON shape of each play-v1 task field, as projectPlayTask emits it.
 * Hydration rejects any other value, so a compact reply can never hand the
 * browser a row (such as `completionIds: {}`) that play-v1 could not carry.
 * The encoder applies the same checks and keeps such lists on play-v1. */
export const PLAY_TASK_FIELD_SHAPES = Object.freeze({
  id: value => typeof value === 'string',
  label: text, category: text, status: value => typeof value === 'string',
  hidden: flag, obligation: flag, aliases: stringArray, completionGroup: text, completionIds: stringArray,
  level: value => value === null || typeof value === 'string' || Number.isFinite(value),
  primary: flag, generated: flag, equipmentName: text, item: value => text(value) || plainObject(value), rawLabel: text, wiki: text,
  skillRequirements: value => plainObject(value) && Object.values(value).every(level => Number.isFinite(level)),
  blockers: value => Array.isArray(value) && value.every(blocker => plainObject(blocker) && (!own.call(blocker, 'detail') || text(blocker.detail))),
  description: text,
});
/** True when `value` is a valid play-v1 value for task field `key`. */
export const validPlayTaskField = (key, value) => PLAY_TASK_FIELD_SHAPES[key]?.(value) === true;
const checkField = (key, value) => { if (!validPlayTaskField(key, value)) fail(`task field ${key} has an invalid value`); };

/** Set an own enumerable data property. A JSON "__proto__" key stays data and
 * never reaches the Object.prototype setter. */
export function setOwn(target, key, value) {
  if (key === '__proto__') Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  else target[key] = value;
}

/** Deep copy of a JSON value, so hydrated rows never alias shared table values. */
export function cloneJSON(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const copy = new Array(value.length);
    for (let index = 0; index < value.length; index++) copy[index] = cloneJSON(value[index]);
    return copy;
  }
  const copy = {};
  for (const key of Object.keys(value)) setOwn(copy, key, cloneJSON(value[key]));
  return copy;
}

// A validated column over `length` rows. Code columns are read by position and
// sparse columns by an advancing cursor, so their rows are read in order.
// Every referenced value is checked against the column's field shape once,
// where it is read, so each row then takes it unchecked.
function columnReader(encoded, length, values, key) {
  if (encoded === undefined) return undefined;
  if (!plainObject(encoded)) fail('column must be an object');
  const checked = new Set();
  const ref = value => {
    if (value === -1) return ABSENT;
    if (!count(value) || value >= values.length) fail('column value reference is out of range');
    if (key !== undefined && !checked.has(value)) { checkField(key, values[value]); checked.add(value); }
    return values[value];
  };
  if (typeof encoded.c === 'string') {
    if (encoded.c.length !== length) fail('column code length does not match its rows');
    const entries = encoded.v ?? [];
    if (!Array.isArray(entries) || entries.length > CODE_ALPHABET.length) fail('column code table is invalid');
    return { codes: encoded.c, table: entries.map(ref) };
  }
  if (Array.isArray(encoded.s)) {
    const pairs = encoded.s;
    if (pairs.length % 2) fail('sparse column needs position/value pairs');
    const positions = new Array(pairs.length / 2), resolved = new Array(pairs.length / 2);
    let position = -1;
    for (let index = 0; index < pairs.length; index += 2) {
      const gap = pairs[index];
      if (!count(gap)) fail('sparse column gap is invalid');
      position += gap + 1;
      if (position >= length) fail('sparse column position is out of range');
      positions[index / 2] = position; resolved[index / 2] = ref(pairs[index + 1]);
    }
    return { positions, values: resolved };
  }
  return fail('column encoding is unknown');
}

function codeValue(reader, position) {
  const char = reader.codes.charCodeAt(position);
  if (char === DOT) return BASELINE;
  if (char === DASH) return ABSENT;
  const code = char < 128 ? CODE_INDEX[char] : -1;
  if (code < 0 || code >= reader.table.length) fail('column code is unknown');
  return reader.table[code];
}

/** Decode one column: an Array of length `length` holding BASELINE, ABSENT or a table value. */
export function decodeColumn(encoded, length, values, key) {
  const out = new Array(length).fill(BASELINE), reader = columnReader(encoded, length, values, key);
  if (!reader) return out;
  if (reader.codes !== undefined) for (let index = 0; index < length; index++) out[index] = codeValue(reader, index);
  else for (let index = 0; index < reader.positions.length; index++) out[reader.positions[index]] = reader.values[index];
  return out;
}

/** Validate a catalogue once and index it for hydration. */
export function indexTaskCatalogue(catalogue) {
  if (!plainObject(catalogue) || catalogue.format !== TASK_CATALOGUE_FORMAT || catalogue.schemaVersion !== TASK_CATALOGUE_SCHEMA) fail('unsupported catalogue');
  if (typeof catalogue.catalogueDigest !== 'string' || !catalogue.catalogueDigest) fail('catalogue digest is missing');
  if (catalogue.datasetDigest !== null && typeof catalogue.datasetDigest !== 'string') fail('catalogue dataset digest is malformed');
  const { ids, labels, categoryNames, categories, kindNames, kinds, neverShow, values = [] } = catalogue;
  const length = catalogue.count;
  if (!count(length) || length > MAX_CATALOGUE_ROWS) fail('catalogue size is out of range');
  if (!Array.isArray(ids) || ids.length !== length || !Array.isArray(labels) || labels.length !== length
    || !stringArray(categoryNames) || !Array.isArray(categories) || categories.length !== length
    || !stringArray(kindNames) || !Array.isArray(kinds) || kinds.length !== length || !Array.isArray(neverShow)
    || !Array.isArray(values)) fail('catalogue columns are malformed');
  const idIndex = new Map(), label = new Array(length), category = new Array(length);
  for (let index = 0; index < length; index++) {
    const id = ids[index];
    if (typeof id !== 'string' || idIndex.has(id)) fail('catalogue ids must be unique strings');
    idIndex.set(id, index);
    const name = labels[index];
    if (name === null) label[index] = ABSENT;
    else if (typeof name === 'string') label[index] = name;
    else fail('catalogue labels must be strings or null');
    const code = categories[index];
    if (code === -1) category[index] = ABSENT;
    else if (count(code) && code < categoryNames.length) category[index] = categoryNames[code];
    else fail('catalogue category is out of range');
    const kind = kinds[index];
    if (kind !== -1 && !(count(kind) && kind < kindNames.length)) fail('catalogue kind is out of range');
  }
  for (const entry of neverShow) if (!count(entry) || entry >= length) fail('catalogue NeverShow entry is out of range');
  const fields = catalogue.fields ?? {};
  if (!plainObject(fields)) fail('catalogue fields are malformed');
  for (const key of Object.keys(fields)) if (!TEMPLATE_KEYS.includes(key) || key === 'label' || key === 'category') fail(`catalogue field ${key} is unknown`);
  const columns = { label, category };
  for (const key of TEMPLATE_KEYS) {
    if (key === 'label' || key === 'category') continue;
    const reader = columnReader(fields[key], length, values, key);
    // A catalogue template has no baseline of its own: unlisted means absent.
    // A field the catalogue never lists has no column at all.
    if (!reader) continue;
    const column = new Array(length).fill(ABSENT);
    if (reader.codes !== undefined) {
      for (let index = 0; index < length; index++) { const value = codeValue(reader, index); if (value !== BASELINE) column[index] = value; }
    } else for (let index = 0; index < reader.positions.length; index++) column[reader.positions[index]] = reader.values[index];
    columns[key] = column;
  }
  return Object.freeze({ catalogueDigest: catalogue.catalogueDigest, datasetDigest: catalogue.datasetDigest, count: length, ids, idIndex, columns });
}

/** The value a row takes when its column says BASELINE. */
export function baselineValue(index, key, row, columns) {
  if (row.hidden && HIDDEN_OMITS.has(key)) return ABSENT;
  const column = columns[key];
  return column ? column[index] : ABSENT;
}

/** The ordered keys a catalogue-encoded row may carry. */
export function canonicalRow(row) {
  if (!plainObject(row)) return false;
  let previous = -1, first = true;
  for (const key of Object.keys(row)) {
    const order = ROW_KEY_ORDER.get(key);
    if (order === undefined || order <= previous || (first && key !== 'id') || row[key] === undefined) return false;
    previous = order; first = false;
  }
  return !first;
}

// Rows are built by a constructor whose prototype is Object.prototype, so they
// are indistinguishable from `{ id }` literals; V8 sizes constructed objects
// for the fields later added to them, instead of growing a separate store.
function CatalogueRow(id) { this.id = id; }
CatalogueRow.prototype = Object.prototype;

function hydrateRows(encoded, index) {
  if (!plainObject(encoded)) fail('tasks must be an encoded object');
  const { runs, inline = [], values = [], fields = {} } = encoded;
  if (!Array.isArray(runs) || runs.length % 2 || !Array.isArray(inline) || !Array.isArray(values) || !plainObject(fields)) fail('tasks are malformed');
  for (const key of Object.keys(fields)) if (key === 'id' || !ROW_KEY_ORDER.has(key)) fail(`row field ${key} is unknown`);
  // Bound the expanded list before allocating it: each run is small, but a
  // malformed reply could still sum them to an enormous list.
  let catalogueRows = 0, inlineRows = 0, total = 0;
  for (let run = 0; run < runs.length; run += 2) {
    const start = runs[run], size = runs[run + 1];
    if (!count(size) || size === 0) fail('row run size is invalid');
    if (!Number.isSafeInteger(start)) fail('row run kind is unknown');
    if (start >= 0) {
      if (start + size > index.count) fail('row run is outside the catalogue');
      catalogueRows += size;
    } else if (start === INLINE_RUN) inlineRows += size;
    else if (start !== NULL_RUN) fail('row run kind is unknown');
    total += size;
    if (total > MAX_PLAY_V2_ROWS) fail('task list exceeds the protocol row limit');
  }
  if (inlineRows !== inline.length) fail(inlineRows > inline.length ? 'inline rows are missing' : 'inline rows are unused');
  for (const row of inline) {
    if (!plainObject(row) || typeof row.id !== 'string') fail('inline rows must be task objects');
    for (const key of Object.keys(row)) if (ROW_KEY_ORDER.has(key)) checkField(key, row[key]);
  }

  // Visit only columns that can contribute a value: an override column or a
  // catalogue template. Status, hidden and obligation are usually the only ones.
  const active = [], codes = [], tables = [], positions = [], sparse = [], cursors = [], templates = [], omitted = [];
  for (let key = 1; key < ROW_KEYS.length; key++) {
    const name = ROW_KEYS[key], reader = columnReader(fields[name], catalogueRows, values, name), template = index.columns[name];
    if (!reader && !template) continue;
    active.push(key); codes.push(reader?.codes); tables.push(reader?.table);
    positions.push(reader?.positions); sparse.push(reader?.values); cursors.push(0);
    templates.push(template); omitted.push(HIDDEN_OMITS.has(name));
  }
  const ids = index.ids, activeCount = active.length;
  const tasks = new Array(total);
  let position = 0, rowPosition = 0, inlinePosition = 0;
  for (let run = 0; run < runs.length; run += 2) {
    const start = runs[run], size = runs[run + 1];
    if (start === NULL_RUN) { for (let step = 0; step < size; step++) tasks[position++] = null; continue; }
    // Inline rows are copied, so hydrating one reply twice yields independent lists.
    if (start === INLINE_RUN) { for (let step = 0; step < size; step++) tasks[position++] = cloneJSON(inline[inlinePosition++]); continue; }
    for (let catalogueIndex = start, end = start + size; catalogueIndex < end; catalogueIndex++) {
      const row = new CatalogueRow(ids[catalogueIndex]);
      let hidden = false;
      for (let slot = 0; slot < activeCount; slot++) {
        let value = BASELINE;
        const code = codes[slot];
        if (code !== undefined) {
          const char = code.charCodeAt(rowPosition);
          if (char === DASH) value = ABSENT;
          else if (char !== DOT) {
            const entry = char < 128 ? CODE_INDEX[char] : -1;
            if (entry < 0 || entry >= tables[slot].length) fail('column code is unknown');
            value = tables[slot][entry];
          }
        } else {
          const at = positions[slot];
          if (at !== undefined && at[cursors[slot]] === rowPosition) value = sparse[slot][cursors[slot]++];
        }
        if (value === BASELINE) {
          const template = templates[slot];
          if (template === undefined || (hidden && omitted[slot])) continue;
          value = template[catalogueIndex];
        }
        if (value === ABSENT) continue;
        const key = active[slot];
        // Shared table and catalogue objects are copied; primitives are not.
        row[ROW_KEYS[key]] = value !== null && typeof value === 'object' ? cloneJSON(value) : value;
        if (key === HIDDEN_KEY) hidden = !!value;
      }
      tasks[position++] = row; rowPosition++;
    }
  }
  return tasks;
}

function hydratePresentation(presentation, index) {
  if (!plainObject(presentation) || presentation.encoding !== PRESENTATION_REFS) return cloneJSON(presentation);
  const out = {};
  for (const key of Object.keys(presentation)) {
    if (key === 'encoding') continue;
    const refs = presentation[key];
    if (!Array.isArray(refs)) fail('presentation references must be arrays');
    const rows = new Array(refs.length);
    for (let position = 0; position < refs.length; position++) {
      const ref = refs[position];
      if (typeof ref === 'string') rows[position] = { id: ref };
      else if (count(ref) && ref < index.count) rows[position] = { id: index.ids[ref] };
      else fail('presentation reference is out of range');
    }
    setOwn(out, key, rows);
  }
  return out;
}

/** Rebuild the exact play-v1 value from a play-v2 value and its indexed catalogue.
 * Throws a PLAY_V2_INVALID TypeError for a digest mismatch or malformed input. */
export function hydratePlayV2(value, catalogue) {
  if (!plainObject(value) || value.format !== PLAY_V2_VIEW) fail('not a play-v2 value');
  const index = catalogue?.idIndex instanceof Map ? catalogue : indexTaskCatalogue(catalogue);
  if (value.catalogueDigest !== index.catalogueDigest) throw Object.assign(new TypeError('play-v2: catalogue digest mismatch'), { code: 'PLAY_V2_CATALOGUE_MISMATCH' });
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === 'format') out.format = 'play-v1';
    else if (key === 'catalogueDigest') continue;
    else if (key === 'tasks') out.tasks = hydrateRows(value.tasks, index);
    else if (key === 'presentation') out.presentation = hydratePresentation(value.presentation, index);
    else setOwn(out, key, cloneJSON(value[key]));
  }
  if (!Array.isArray(out.tasks)) fail('tasks are missing');
  return out;
}
