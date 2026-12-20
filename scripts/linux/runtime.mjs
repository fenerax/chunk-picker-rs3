import path from 'node:path';
import { admissionMode } from '../../app/storage/beta-links.mjs';
import { snapshotRoot } from '../../app/storage/snapshot.mjs';
import { warmStoreAllowed } from '../../app/tasks/warm-store.mjs';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { isPrivateClient } from '../../app/security/request.mjs';
import { sanitizeExecutionEnvironment } from '../private-companion/release-identity.mjs';
import { encode, inventory, json, noLinks, outside, sha } from './files.mjs';
export { assertServiceAccess, serviceIdentity } from './service-access.mjs';

export function validateServicePaths(settings) {
  admissionMode(settings.multiPicker);
  if (['registryDir', 'pickerRoot', 'tombstoneDir'].some(key => !path.isAbsolute(settings.multiPicker?.[key] ?? ''))) throw new Error('Complete absolute service roots required.');
  const roots = [settings.dataDir, settings.multiPicker.registryDir, settings.multiPicker.pickerRoot,
    settings.multiPicker.tombstoneDir, snapshotRoot(settings.dataDir), settings.controlDir, settings.scratchRoot, settings.backupDir].filter(Boolean);
  if (roots.some(root => !path.isAbsolute(root))) throw new Error('Absolute service roots required.');
  for (const [index, root] of roots.entries()) for (const other of roots.slice(index + 1)) { outside(root, other); outside(other, root); }
}

export async function readRelease(pointerFile, dataDir) {
  await noLinks(pointerFile);
  return inspectRelease(await readFile(pointerFile), dataDir, pointerFile);
}
async function inspectRelease(bytes, dataDir, pointerFile) {
  const pointer = JSON.parse(bytes);
  await noLinks(pointer.config.path);
  const configBytes = await readFile(pointer.config.path);
  if (sha(configBytes) !== pointer.config.sha256) throw new Error('Release configuration pin changed.');
  const config = JSON.parse(configBytes);
  backupRetention(config);
  if (path.resolve(config.dataDir) !== path.resolve(dataDir)) throw new Error('Release names another store.');
  if (!path.isAbsolute(config.coreRoot)) throw new Error('Release root must be absolute.');
  for (const pin of [config.selection, config.profile, config.addons, ...Object.values(config.packs ?? {})].filter(Boolean)) {
    await noLinks(pin.path);
    if (sha(await readFile(pin.path)) !== pin.sha256) throw new Error('Release input pin changed.');
  }
  // The digest is checked again after probes. Releases must be immutable and
  // owned by an account other than the application service account.
  const tree = await inventory(config.coreRoot, { ignoreRoot: ['.git', '.local', 'var', 'node_modules'] });
  return { pointerFile, pointer, pointerBytes: bytes, config, identity: sha(encode(tree) + sha(bytes)) };
}
export async function assertSameRelease(release) {
  if ((await inspectRelease(release.pointerBytes, release.config.dataDir, release.pointerFile)).identity !== release.identity) throw new Error('Release changed during the operation.');
}
export function runtimeEnvironment(config, { probe = false } = {}) {
  const overrides = { RS3_DATASET: config.datasetId ?? 'duo-legacy', RS3_TASK_WORKER_MODE: 'process' };
  const assign = (key, value) => { if (value !== undefined && value !== null) overrides[key] = String(value); };
  assign('RS3_PACKS_DIR', config.packsDir);
  assign('RS3_PACK_SELECTION', config.selection?.path);
  assign('RS3_DATASET_PROFILE', config.profile?.path); assign('RS3_DATASET_PROFILE_SHA256', config.profile?.sha256);
  assign('RS3_PRIVATE_ADDON', config.addons?.path); assign('RS3_PRIVATE_ADDON_SHA256', config.addons?.sha256);
  assign('RS3_WORKER_IDLE_MS', config.runtimeOptions?.workerIdleMs);
  for (const key of ['RS3_STORE_MAX_BYTES', 'RS3_STORE_MAX_FILES', 'RS3_STORE_MIN_FREE_BYTES', 'RS3_LOGIN_MAX_MAPS', 'RS3_JOURNALED_SAVE', 'RS3_WASM_SOLVER', 'RS3_COLD_SOLVER_PUBLISH_DELAY_MS', 'RS3_PLUGIN_LIVE_WORLDS']) assign(key, process.env[key]);
  if (!probe) {
    for (const [key, value] of Object.entries(process.env)) if (/^RS3_(?:SIGNIN|ADMIN_ACCOUNT_IDS|(?:DISCORD|GOOGLE)_CLIENT_(?:ID|SECRET_FILE)|OPERATOR_CONTACT|STATUS_URL|DATA_LOCATION)$/.test(key)) assign(key, value);
    // The public listener must have an explicit public role, independent of headers.
    overrides.RS3_LOOPBACK_ROLE = 'public';
  } else overrides.RS3_SIGNIN = 'off';
  return sanitizeExecutionEnvironment(process.env, { overrides });
}
export async function openApplication(config, dataDir, { probe = false, liveSwap, host, port, loopbackPort } = {}) {
  const backupRetentionMs = backupRetention(config);
  const bindHost = host ?? config.host;
  const bindPort = port ?? config.port;
  const bindLoopbackPort = loopbackPort !== undefined ? loopbackPort : (probe ? undefined : config.loopbackPort);
  // Process-owned runtime: serve/probe run as dedicated children; rehearse's
  // public API launches a child too. Do not call this in an operator process.
  if (!probe && (!isPrivateClient(bindHost) || !Number.isInteger(bindPort) || !Number.isInteger(bindLoopbackPort)
    || (bindPort !== 0 && bindPort === bindLoopbackPort))) throw new Error('Distinct explicit private and public listener configuration is required.');
  if (config.multiPicker) {
    validateServicePaths({ dataDir, multiPicker: config.multiPicker });
  }
  const environment = runtimeEnvironment(config, { probe });
  if (!probe) environment.RS3_PUBLIC_ORIGIN = (await readFile(config.publicOriginFile, 'utf8')).trim();
  for (const key of Object.keys(process.env)) if (/^RS3_|^NODE_(?:OPTIONS|PATH)$/.test(key)) delete process.env[key];
  Object.assign(process.env, environment);
  const server = await import(pathToFileURL(path.join(config.coreRoot, 'app/server.mjs')).href);
  const options = { dataDir, host: bindHost, port: bindPort, loopbackPort: bindLoopbackPort,
    loopbackRole: 'public', predictionPrewarm: !probe, backupRetentionMs, ...(liveSwap ? { liveSwap } : {}),
    retention: Object.fromEntries(Object.entries({ backupDays: config.runtimeOptions?.backupDays, historyEntries: config.runtimeOptions?.historyEntries }).filter(([, value]) => value != null)) };
  if (!probe && config.multiPicker) options.multiPicker = { ...config.multiPicker, recoveryInputs: { ...config.packs,
    ...(config.selection ? { selection: config.selection } : {}), ...(config.profile ? { profile: config.profile } : {}), ...(config.addons ? { addons: config.addons } : {}) } };
  if (probe || !warmStoreAllowed()) options.taskWorkerOptions = { warmStoreDirectory: false };
  if (probe) {
    options.runeMetrics = options.originalSync = { fetchImpl: async () => { throw new Error('Offline recovery probe.'); } };
    return server.createServer(options);
  }
  return server.startServer(options);
}
export const DEFAULT_OPERATOR_CONFIG = '/etc/chunk-picker/operator.json';
export async function operatorSettings(file = process.env.RS3_OPERATOR_CONFIG) {
  if (!file || !path.isAbsolute(file)) throw new Error('Set an absolute operator configuration path.');
  await noLinks(file);
  const settings = await json(file);
  backupRetention(settings);
  for (const key of ['current', 'dataDir', 'controlDir', 'scratchRoot', 'backupDir']) if (!path.isAbsolute(settings[key] ?? '')) throw new Error('Operator paths must be absolute.');
  // Adjacent binding and status files belong beside the resolved store directory.
  settings.dataDir = path.resolve(settings.dataDir);
  if (settings.service !== 'chunk-picker.service') throw new Error('Unexpected service identity.');
  if (settings.multiPicker) {
    validateServicePaths(settings);
  }
  return settings;
}

export function assertOperatorService(settings, release) {
  if (backupRetention(settings) !== backupRetention(release.config)) throw new Error('Operator and release backup retention differ.');
  if (!!settings.multiPicker !== !!release.config.multiPicker) throw new Error('Operator and release service options differ.');
  if (settings.multiPicker && admissionMode(settings.multiPicker) !== admissionMode(release.config.multiPicker)) throw new Error('Operator and release admission policies differ.');
  if (settings.multiPicker) for (const key of ['registryDir', 'pickerRoot', 'tombstoneDir']) {
    if (settings.multiPicker[key] !== release.config.multiPicker[key]) throw new Error('Operator and release service roots differ.');
  }
}

// Disclosure only: the operator must independently enforce this period across
// every retained copy. Omit it when count/calendar policies cannot guarantee it.
export function backupRetention(config) {
  const value = config.backupRetentionMs;
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > 10 * 366 * 86400000))
    throw new TypeError('backupRetentionMs must be a positive integer of at most ten years in milliseconds.');
  return value;
}
