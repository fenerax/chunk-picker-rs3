import { createHash } from 'node:crypto';
import { projectPlayTask, PLAY_VIEW } from './play-view.mjs';
import { PLAY_V2_VIEW, TASK_CATALOGUE_FORMAT, TASK_CATALOGUE_SCHEMA, PRESENTATION_REFS, ROW_KEYS, TEMPLATE_KEYS, CODE_ALPHABET,
  HIDDEN_OMITS, ROW_KEY_ORDER, BASELINE, ABSENT, INLINE_RUN, NULL_RUN, indexTaskCatalogue, setOwn, validPlayTaskField } from './play-v2-hydrate.mjs';

export { PLAY_V2_VIEW } from './play-v2-hydrate.mjs';
export const isPlayTaskView = view => view === PLAY_VIEW || view === PLAY_V2_VIEW;

const own = Object.prototype.hasOwnProperty;
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const OBJECT_PROTOTYPE = Object.prototype;

/** Exact structural equality of two JSON-shaped values, key order included.
 * It may report a false difference (NaN, toJSON, exotic prototypes): the
 * encoder then ships an explicit override, which is always correct. */
function sameJSON(left, right) {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++) if (!sameJSON(left[index], right[index])) return false;
    return true;
  }
  if (Array.isArray(right) || Object.getPrototypeOf(left) !== OBJECT_PROTOTYPE || Object.getPrototypeOf(right) !== OBJECT_PROTOTYPE) return false;
  const leftKeys = Object.keys(left), rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (let index = 0; index < leftKeys.length; index++) {
    const key = leftKeys[index];
    if (key !== rightKeys[index] || !sameJSON(left[key], right[key])) return false;
  }
  return true;
}

// One per-response value table. Repeated blockers, aliases and labels are
// stored once and referenced by index from every column that uses them.
// Primitives key the map directly; objects key it by their JSON text.
function valueTable() {
  const values = [], primitives = new Map(), objects = new Map(), objectRefs = new Map();
  return { values, ref(value) {
    if (value === ABSENT) return -1;
    if (value !== null && typeof value === 'object') {
      const cached = objectRefs.get(value);
      if (cached !== undefined) return cached;
      const key = JSON.stringify(value);
      let ref = objects.get(key);
      if (ref === undefined) { ref = values.length; values.push(value); objects.set(key, ref); }
      objectRefs.set(value, ref);
      return ref;
    }
    let ref = primitives.get(value);
    if (ref === undefined) { ref = values.length; values.push(value); primitives.set(value, ref); }
    return ref;
  } };
}

const digits = value => value < 0 ? 1 + digits(-value) : value < 10 ? 1 : value < 100 ? 2 : value < 1000 ? 3 : value < 10000 ? 4 : value < 100000 ? 5 : String(value).length;
const DOT = 46, DASH = 45;

/** Encode a column from its overrides, sorted [position, ref] pairs over
 * `length` rows, as the shorter of a one-character-per-row code string and
 * sparse [gap, ref] pairs. Sizes are computed, not serialized. */
function encodeOverrides(positions, refs, length) {
  if (!positions.length) return undefined;
  const local = new Map();
  let sparseLength = 8 + positions.length * 2 - 1, localLength = 0, previous = -1, codable = true;
  for (let index = 0; index < positions.length; index++) {
    const ref = refs[index];
    sparseLength += digits(positions[index] - previous - 1) + digits(ref); previous = positions[index];
    if (ref !== -1 && !local.has(ref)) {
      if (local.size >= CODE_ALPHABET.length) codable = false;
      else { local.set(ref, local.size); localLength += digits(ref) + 1; }
    }
  }
  const codeLength = 8 + length + (local.size ? 6 + localLength : 0);
  if (!codable || sparseLength <= codeLength) {
    const sparse = new Array(positions.length * 2);
    previous = -1;
    for (let index = 0; index < positions.length; index++) {
      sparse[index * 2] = positions[index] - previous - 1; sparse[index * 2 + 1] = refs[index]; previous = positions[index];
    }
    return { s: sparse };
  }
  const codes = Buffer.alloc(length, DOT);
  for (let index = 0; index < positions.length; index++) {
    const ref = refs[index];
    codes[positions[index]] = ref === -1 ? DASH : CODE_ALPHABET.charCodeAt(local.get(ref));
  }
  const c = codes.toString('latin1');
  return local.size ? { c, v: [...local.keys()] } : { c };
}

function encodeStates(states, table) {
  const positions = [], refs = [];
  for (let position = 0; position < states.length; position++) {
    if (states[position] === BASELINE) continue;
    positions.push(position); refs.push(table.ref(states[position]));
  }
  return encodeOverrides(positions, refs, states.length);
}

/** Build the immutable static task catalogue for one dataset and worker catalogue.
 * Rows keep their first occurrence; the digest covers dataset, schema and entries.
 * `bytes` (the served JSON) and `index` (the encoder's lookup) are built on first use. */
export function buildTaskCatalogue(rows, { datasetDigest = null, neverShow = () => false } = {}) {
  const seen = new Set(), entries = [];
  for (const row of rows ?? []) {
    if (!plainObject(row) || typeof row.id !== 'string' || seen.has(row.id)) continue;
    seen.add(row.id); entries.push(row);
  }
  const table = valueTable(), categoryNames = [], categoryCodes = new Map(), kindNames = [], kindCodes = new Map();
  const code = (names, codes, value) => {
    if (typeof value !== 'string') return -1;
    let index = codes.get(value);
    if (index === undefined) { index = names.length; names.push(value); codes.set(value, index); }
    return index;
  };
  const ids = [], labels = [], categories = [], kinds = [], neverShowIndices = [];
  const states = Object.fromEntries(TEMPLATE_KEYS.filter(key => key !== 'label' && key !== 'category').map(key => [key, []]));
  entries.forEach((row, index) => {
    const template = projectPlayTask(row, { retainHiddenDisplay: true });
    ids.push(row.id);
    labels.push(own.call(template, 'label') && template.label !== undefined ? template.label : null);
    categories.push(own.call(template, 'category') ? code(categoryNames, categoryCodes, template.category) : -1);
    kinds.push(code(kindNames, kindCodes, row.kind));
    if (neverShow(row)) neverShowIndices.push(index);
    // A value play-v1 could not carry is left out of the template; rows that
    // carry it keep their whole list on play-v1 (see encodeRows).
    for (const key of Object.keys(states)) states[key].push(own.call(template, key) && template[key] !== undefined && validPlayTaskField(key, template[key]) ? template[key] : BASELINE);
  });
  // Labels and categories are the large columns; the play-v1 template stores
  // everything else sparsely. A non-string label/category falls back to inline
  // values via the row encoder, so the catalogue never guesses.
  labels.forEach((label, index) => { if (label !== null && typeof label !== 'string') labels[index] = null; });
  const fields = {};
  for (const [key, column] of Object.entries(states)) {
    const encoded = encodeStates(column, table);
    if (encoded) fields[key] = encoded;
  }
  const body = { format: TASK_CATALOGUE_FORMAT, schemaVersion: TASK_CATALOGUE_SCHEMA, datasetDigest, count: ids.length,
    ids, labels, categoryNames, categories, kindNames, kinds, neverShow: neverShowIndices, values: table.values, fields };
  const catalogueDigest = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const value = { ...body, catalogueDigest };
  let bytes, index;
  return { value, catalogueDigest,
    get bytes() { return bytes ??= Buffer.from(JSON.stringify(value)); },
    get index() { return index ??= indexTaskCatalogue(value); } };
}

function encodeRows(tasks, index) {
  const runs = [], inline = [];
  let catalogueRows = 0;
  const push = (start, contiguous) => {
    const last = runs.length - 2;
    if (last >= 0 && contiguous(runs[last], runs[last + 1])) runs[last + 1]++;
    else runs.push(start, 1);
  };
  const keyCount = ROW_KEYS.length, templates = new Array(keyCount), omitted = new Array(keyCount), templateKeys = [], hiddenTemplateKeys = [];
  const positions = [], values = [];
  for (let key = 1; key < keyCount; key++) {
    templates[key] = index.columns[ROW_KEYS[key]]; omitted[key] = HIDDEN_OMITS.has(ROW_KEYS[key]);
    if (templates[key]) {
      templateKeys.push(key);
      if (!omitted[key]) hiddenTemplateKeys.push(key);
    }
    positions[key] = []; values[key] = [];
  }
  const ids = index.ids;
  const order = new Int8Array(keyCount), keyNames = new Array(keyCount);
  for (let position = 0; position < tasks.length; position++) {
    const row = tasks[position];
    if (row === null || row === undefined) { push(NULL_RUN, start => start === NULL_RUN); continue; }
    // play-v1 rows are task objects; anything else stays on play-v1.
    if (!plainObject(row) || typeof row.id !== 'string') return undefined;
    // A catalogue row carries only play-v1 keys, in play-v1 order, id first.
    let keyLen = 0, canonical = true, previous = 0;
    for (const name in row) {
      if (!own.call(row, name)) continue;
      if (keyLen === 0) {
        if (name !== 'id') canonical = false;
      } else if (canonical) {
        const key = ROW_KEY_ORDER.get(name);
        if (key === undefined || key <= previous || row[name] === undefined) canonical = false;
        else { order[keyLen] = previous = key; keyNames[keyLen] = name; }
      }
      keyLen++;
    }
    if (keyLen === 0 || keyLen > keyCount) canonical = false;
    const catalogueIndex = canonical ? (ids && ids[position] === row.id ? position : index.idIndex.get(row.id)) : undefined;
    if (catalogueIndex === undefined) {
      // The hydrator rejects a field value play-v1 could not carry; keep such a list on play-v1.
      for (const name in row) if (own.call(row, name) && ROW_KEY_ORDER.has(name) && row[name] !== undefined && !validPlayTaskField(name, row[name])) return undefined;
      inline.push(row); push(INLINE_RUN, start => start === INLINE_RUN); continue;
    }
    push(catalogueIndex, (start, size) => start >= 0 && start + size === catalogueIndex);
    const hidden = !!row.hidden;
    let present = 0;
    for (let at = 1; at < keyLen; at++) {
      const key = order[at], name = keyNames[at], actual = row[name];
      present |= 1 << key;
      const template = templates[key], baseline = (hidden && omitted[key]) || !template ? ABSENT : template[catalogueIndex];
      if (actual === baseline || baseline !== ABSENT && sameJSON(actual, baseline)) continue;
      // Template values are already valid; an override must be too (see the hydrator).
      if (!validPlayTaskField(name, actual)) return undefined;
      positions[key].push(catalogueRows); values[key].push(actual);
    }
    // A template value the row does not carry is an explicit absence.
    const checkTemplates = hidden ? hiddenTemplateKeys : templateKeys;
    for (let at = 0; at < checkTemplates.length; at++) {
      const key = checkTemplates[at];
      if (present & (1 << key) || templates[key][catalogueIndex] === ABSENT) continue;
      positions[key].push(catalogueRows); values[key].push(ABSENT);
    }
    catalogueRows++;
  }
  const table = valueTable(), fields = {};
  for (let key = 1; key < keyCount; key++) {
    if (!positions[key].length) continue;
    // Each row adds at most one override per key, so positions ascend.
    const refs = values[key].map(value => table.ref(value));
    fields[ROW_KEYS[key]] = encodeOverrides(positions[key], refs, catalogueRows);
  }
  return { runs, ...(inline.length ? { inline } : {}), ...(table.values.length ? { values: table.values } : {}), fields };
}

function encodePresentation(presentation, index) {
  if (!plainObject(presentation) || own.call(presentation, 'encoding')) return undefined;
  const encoded = { encoding: PRESENTATION_REFS };
  for (const key of Object.keys(presentation)) {
    const rows = presentation[key];
    if (!Array.isArray(rows)) return undefined;
    const refs = new Array(rows.length);
    for (let position = 0; position < rows.length; position++) {
      const row = rows[position];
      if (!plainObject(row) || typeof row.id !== 'string' || Object.keys(row).length !== 1) return undefined;
      refs[position] = index.idIndex.get(row.id) ?? row.id;
    }
    setOwn(encoded, key, refs);
  }
  return encoded;
}

/** Encode a play-v1 value (a projected object or a parsed one). Returns
 * undefined when it is not a play-v1 task value; callers then serve play-v1. */
export function encodePlayV2(value, index) {
  if (!plainObject(value) || value.format !== PLAY_VIEW || !Array.isArray(value.tasks) || own.call(value, 'catalogueDigest')
    || (plainObject(value.presentation) && own.call(value.presentation, 'encoding'))) return undefined;
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === 'format') { out.format = PLAY_V2_VIEW; out.catalogueDigest = index.catalogueDigest; }
    else if (key === 'tasks') { out.tasks = encodeRows(value.tasks, index); if (!out.tasks) return undefined; }
    else if (key === 'presentation') out.presentation = encodePresentation(value.presentation, index) ?? value.presentation;
    else setOwn(out, key, value[key]);
  }
  return out;
}

/** play-v2 JSON bytes for a play-v1 value, or undefined when the codec cannot
 * describe it or the compact form is not smaller than `limit` bytes. */
export function encodePlayV2JSON(value, index, limit = Infinity) {
  const encoded = encodePlayV2(value, index);
  if (!encoded) return undefined;
  const bytes = Buffer.from(JSON.stringify(encoded));
  return bytes.length < limit ? bytes : undefined;
}
