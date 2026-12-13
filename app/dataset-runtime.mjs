import { readStartupJSON, showStartupError } from './startup-read.mjs';

// One immutable provider per process/isolate. Resolve it before any dependent
// module materializes identities, rules or indexes. Packs contain data only.
const node = typeof process !== 'undefined' && !!process.versions?.node;
const recorded = new Map();
let encode = value => value;
export let selectedDataset = await (async () => {
  if (node) {
    const [{ resolveDataset, encodeDatasetValue }, { workerData }] = await Promise.all([
      import('./datasets.mjs'), import('node:worker_threads'),
    ]);
    encode = encodeDatasetValue;
    return resolveDataset(workerData?.datasetSelection ?? {});
  }
  // Versioned module URLs (/v/<16-hex>/...) carry a content digest covering the
  // dataset, so their runtime and catalogue JSONs can be served from disk cache.
  // Split authored identity tables (~2.9 MB) out of initial boot; they are only
  // needed on demand by Profile, Finish Line and Group Goal item search.
  const versionPrefix = /^\/v\/[a-f0-9]{16}(?=\/)/.exec(new URL(import.meta.url).pathname)?.[0] ?? '';
  const payload = await readStartupJSON(
    versionPrefix ? `${versionPrefix}/data/dataset-runtime-core.json` : '/data/dataset-runtime.json',
    versionPrefix ? { cache: 'default' } : undefined).catch(error => { showStartupError(error); throw error; });
  function decode(value) {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (item !== null && typeof item === 'object') value[i] = decode(item);
      }
      return value;
    }
    const tag = value.$datasetType;
    if (tag === 'Undefined') return undefined;
    if (tag === 'Set') {
      const entries = value.entries, out = new Set();
      for (let i = 0; i < entries.length; i++) out.add(decode(entries[i]));
      return out;
    }
    if (tag === 'Map') {
      const entries = value.entries, out = new Map();
      for (let i = 0; i < entries.length; i++) out.set(decode(entries[i][0]), decode(entries[i][1]));
      return out;
    }
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      const row = value[key];
      if (row !== null && typeof row === 'object') value[key] = decode(row);
    }
    return value;
  }
  const rawValues = payload.values, decodedValues = new Map(), cache = new Map();
  let identityLoaded = !versionPrefix, identityLoading;
  function ensureIdentity() {
    if (identityLoaded) return Promise.resolve();
    if (!identityLoading) {
      identityLoading = readStartupJSON(`${versionPrefix}/data/dataset-runtime-identity.json`, { cache: 'default' })
        .then(extra => {
          for (const [key, value] of Object.entries(extra?.values ?? {})) rawValues[key] = value;
          identityLoaded = true;
        })
        .catch(error => { identityLoading = undefined; throw error; });
    }
    return identityLoading;
  }
  return Object.freeze({ ...payload.dataset, capabilities: payload.capabilities,
    gameDefaults: payload.gameDefaults, definitionOverlays: payload.definitionOverlays ?? [],
    ...(versionPrefix ? { assetPrefix: versionPrefix } : {}),
    status: () => payload.dataset,
    ensureIdentity,
    value(key) {
      if (decodedValues.has(key)) return decodedValues.get(key);
      if (!Object.hasOwn(rawValues, key)) throw new Error('Game data does not contain the requested catalogue.');
      const decoded = decode(rawValues[key]);
      decodedValues.set(key, decoded);
      return decoded;
    },
    json(key) {
      const route = key.startsWith('app/data/') ? `${versionPrefix}/data/${key.slice('app/data/'.length)}`
        : key === 'app/web/gallery-fixture-data.json' ? '/gallery-fixture-data.json'
          : `/api/dataset-input?key=${encodeURIComponent(key)}`;
      const immutable = key.startsWith('app/data/');
      if (!cache.has(key)) cache.set(key, readStartupJSON(
        `${route}${route.includes('?') ? '&' : '?'}digest=${payload.dataset.digest}`,
        immutable ? { cache: 'default' } : undefined)
        .catch(error => { cache.delete(key); showStartupError(error); throw error; }));
      return cache.get(key);
    },
  });
})();

// Opt-in CI identity only: never persist provider paths, values or player data.
// Each entrypoint records its first resolved runtime provider. Descendants
// inherit the destination; exclusive creation avoids repeated I/O for workers.
if (node && process.env.RS3_TEST_DATASET_RECEIPT) {
  const start = performance.now();
  let descriptor, closeSync;
  try {
    const fs = await import('node:fs');
    closeSync = fs.closeSync;
    const id = ['duo-legacy', 'open-f2p', 'open-starter'].includes(selectedDataset.id) ? selectedDataset.id : null;
    const digest = typeof selectedDataset.digest === 'string' && /^[a-f0-9]{64}$/.test(selectedDataset.digest) ? selectedDataset.digest : null;
    descriptor = fs.openSync(process.env.RS3_TEST_DATASET_RECEIPT, 'wx');
    fs.writeSync(descriptor, JSON.stringify({ id, digest }) + '\n');
    fs.writeSync(descriptor, JSON.stringify({ overheadMs: performance.now() - start }) + '\n');
  } catch { /* Diagnostics must not change application or test outcomes. */ }
  finally { if (descriptor !== undefined) try { closeSync(descriptor); } catch {} }
}

export const datasetJSON = key => selectedDataset.json(key);
export const ensureIdentityDataset = () => selectedDataset.ensureIdentity ? selectedDataset.ensureIdentity() : Promise.resolve();
function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    if (value instanceof Map) for (const row of value.values()) freeze(row);
    else if (value instanceof Set) for (const row of value) freeze(row);
    else if (Array.isArray(value)) for (let i = 0; i < value.length; i++) freeze(value[i]);
    else for (const key in value) if (Object.hasOwn(value, key)) freeze(value[key]);
    Object.freeze(value);
  }
  return value;
}
export function datasetValue(key, trackedValue) {
  if (!recorded.has(key)) recorded.set(key, freeze(selectedDataset.value(key, trackedValue)));
  return recorded.get(key);
}

const presentationFields = new Set(['label', 'description', 'section', 'help', 'tooltip']);
export function datasetRuleDefinitions(key, trackedValue) {
  let tracked;
  const rows = () => tracked ??= trackedValue();
  const contract = datasetValue(`${key}:contract`, trackedValue && (() => rows().map(row => Object.fromEntries(Object.entries(row)
    .filter(([field]) => !presentationFields.has(field))))));
  const text = datasetValue(`${key}:presentation`, trackedValue && (() => rows().map(row => ({ id: row.id,
    ...Object.fromEntries(Object.entries(row).filter(([field]) => presentationFields.has(field))) }))));
  const byId = new Map(text.map(row => [row.id, row]));
  return Object.freeze(contract.map(row => Object.freeze({ ...row, ...Object.fromEntries(Object.entries(byId.get(row.id) ?? {})
    .filter(([field]) => presentationFields.has(field))) })));
}

export function datasetRuleRecords(key) {
  const contract = datasetValue(`${key}:contract`), text = datasetValue(`${key}:presentation`);
  return freeze(Object.fromEntries(Object.entries(contract).map(([id, row]) => [id, { ...row,
    ...Object.fromEntries(Object.entries(text[id] ?? {}).filter(([field]) => presentationFields.has(field))),
  }])));
}

export function requireSelectedDataset(dataset = selectedDataset) {
  if (dataset.digest !== selectedDataset.digest) throw new Error('Dataset switching requires a new process.');
  return dataset;
}

// Worlds are also copied into protected rule-hook and worker contexts. Carry
// the selected contract without embedding the provider's executable methods.
export function datasetEngineContext(dataset = selectedDataset) {
  requireSelectedDataset(dataset);
  return Object.freeze({ datasetId: dataset.datasetId, datasetContractVersion: dataset.datasetContractVersion,
    digest: dataset.digest, capabilities: dataset.capabilities });
}

// Constructor injection may choose legacy display-metadata roots. All compiled
// gameplay/rule/identity inputs must already be identical to the bootstrap.
export function adoptLegacyMetadataProvider(dataset) {
  const core = provider => JSON.stringify({ capabilities: provider.capabilities,
    definitionOverlays: provider.definitionOverlays ?? [],
    files: provider.files.filter(file => !file.path.startsWith('local-map/') && !file.path.startsWith('local-game/'))
      .map(({ path, bytes, sha256, kind }) => ({ path, bytes, sha256, kind })).sort((a, b) => a.path.localeCompare(b.path)),
  });
  if (dataset.digest !== selectedDataset.digest && core(dataset) !== core(selectedDataset)) {
    throw new Error('Choose the data pack before importing the application, then restart.');
  }
  selectedDataset = dataset;
  return dataset;
}

/** Build indexes from trusted tracked initializers; never evaluate pack code. */
export async function materializeDatasetValues() {
  if (!node) throw new Error('Dataset snapshots are operator-only.');
  if (selectedDataset.materializeValues) return selectedDataset.materializeValues();
  const { DATASET_VALUE_MODULES } = await import('./dataset-inputs.mjs');
  for (const filename of DATASET_VALUE_MODULES) await import(new URL(`../${filename}`, import.meta.url));
  return encode(Object.fromEntries(recorded));
}
