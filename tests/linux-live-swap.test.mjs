// @test dataset=open-f2p
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.RS3_DATASET = 'open-f2p';
const { createServer } = await import('../app/server.mjs');
const { selectedDataset } = await import('../app/dataset-runtime.mjs');
const { createGroupState } = await import('../app/core/state.mjs');
const { bindDatasetStorage } = await import('../app/dataset-binding.mjs');
const { createLiveSwapSupervisor, callSupervisor, supportsLiveSwapCore } = await import('../scripts/linux/live-swap-supervisor.mjs');
const { deployServiceLiveSwap, runServiceOperator } = await import('../scripts/linux/service-operator.mjs');
const { gameplayRoots } = await import('../scripts/linux/service-checkpoint.mjs');
const { matchingPreparation, preparationPath } = await import('../scripts/linux/prepared-rollback.mjs');
const { serviceOperation } = await import('../scripts/linux/service-lock.mjs');
const { releaseWindow } = await import('../scripts/linux/notify.mjs');
const { openRegistry } = await import('../app/storage/registry.mjs');
const { encode, exclusive, exists, sha, json } = await import('../scripts/linux/files.mjs');
const { readRelease } = await import('../scripts/linux/runtime.mjs');
const { digestValue } = await import('../scripts/private-companion/release-identity.mjs');

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const definitions = {
  chunks: { '11825': { Name: 'Port Sarim' }, '11569': { Name: 'Musa Point' } },
  challenges: {},
  walkableChunks: ['11825', '11569'],
  walkableChunksF2P: ['11825', '11569'],
};

function httpRequest(origin, route, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const bytes = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(origin + route, {
      method,
      agent: false,
      headers: {
        ...(bytes === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bytes), Origin: origin }),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
      });
    });
    req.setTimeout(15000, () => req.destroy(new Error(`Timeout: ${method} ${route}`)));
    req.on('error', reject);
    req.end(bytes);
  });
}

function pipeOrSocket(dir) {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\rs3-live-swap-test-${randomUUID()}`
    : path.join(dir, `supervisor-${randomUUID().slice(0, 8)}.sock`);
}

test('multi-picker createServer supports standby boot alongside active writer and sub-second freeze -> activate handover', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mp-liveswap-core-'));
  let serverA, serverB;
  t.after(async () => {
    try { await serverA?.close().catch(() => {}); await serverB?.close().catch(() => {}); }
    finally { await rm(dir, { recursive: true, force: true }); }
  });
  const dataDir = path.join(dir, 'game');
  const multiPicker = {
    admission: 'invite-only',
    registryDir: path.join(dir, 'registry'),
    pickerRoot: path.join(dir, 'pickers'),
    tombstoneDir: path.join(dir, 'tombstones'),
  };
  const initialState = createGroupState([
    { id: 'actor1', name: 'Player One', unlocked: ['11825'] },
    { id: 'actor2', name: 'Player Two', unlocked: ['11569'] },
  ]);

  serverA = await createServer({
    dataset: selectedDataset, dataDir, initialState, definitions, taskMap: {},
    host: '127.0.0.1', port: 0, loopbackPort: 0, loopbackRole: 'public',
    publicOrigin: 'https://picker.example', multiPicker, predictionPrewarm: false,
    liveSwap: { standby: false, strict: false, version: 'rel-a' },
  });
  await serverA.listen();
  const originA = `http://127.0.0.1:${serverA.address().port}`;
  const auth = { Authorization: `Bearer ${serverA.store.getAccessToken()}` };

  // Apply a write on A before standby boots.
  const write1 = await httpRequest(originA, '/api/command', {
    method: 'POST', headers: auth,
    body: { expectedRevision: 0, command: { type: 'set-rule', ruleId: 'access.shared', value: false } },
  });
  assert.equal(write1.status, 200);
  assert.equal(write1.json().state.revision, 1);

  // Boot standby B right beside live A with ZERO lock conflict.
  serverB = await createServer({
    dataset: selectedDataset, dataDir, definitions, taskMap: {},
    host: '127.0.0.1', port: 0, loopbackPort: 0, loopbackRole: 'public',
    publicOrigin: 'https://picker.example', multiPicker, predictionPrewarm: false,
    liveSwap: { standby: true, strict: true, version: 'rel-b' },
  });
  await serverB.listen();
  const originB = `http://127.0.0.1:${serverB.address().port}`;

  const healthBStandby = await httpRequest(originB, '/api/health', { headers: auth });
  assert.equal(healthBStandby.status, 200);
  assert.equal(healthBStandby.json().standby, true);
  assert.equal(healthBStandby.json().savesReady, false);

  // Server A continues accepting writes while B is warmed in standby.
  const write2 = await httpRequest(originA, '/api/command', {
    method: 'POST', headers: auth,
    body: { expectedRevision: 1, command: { type: 'set-rule', ruleId: 'access.shared', value: true } },
  });
  assert.equal(write2.status, 200);
  assert.equal(write2.json().state.revision, 2);

  // Handover: freeze A -> close A -> activate B at exact checkpoint.
  const checkpoint = await serverA.freeze({ requireIdle: true });
  assert.equal(checkpoint.revision, 2);
  await serverA.close();

  const activated = await serverB.activate(checkpoint);
  assert.equal(activated.revision, 2);

  const healthBLive = await httpRequest(originB, '/api/health', { headers: auth });
  assert.equal(healthBLive.status, 200);
  assert.equal(healthBLive.json().standby, false);
  assert.equal(healthBLive.json().savesReady, true);
  assert.equal(healthBLive.json().version, 'rel-b');
  assert.equal(healthBLive.json().revision, 2);

  // Server B accepts new writes immediately and multi-picker beta-link endpoint works.
  const write3 = await httpRequest(originB, '/api/command', {
    method: 'POST', headers: auth,
    body: { expectedRevision: 2, command: { type: 'set-rule', ruleId: 'access.shared', value: false } },
  });
  assert.equal(write3.status, 200);
  assert.equal(write3.json().state.revision, 3);

  const betaList = await httpRequest(originB, '/api/operator/beta-links', {
    method: 'POST', headers: auth, body: { action: 'list' },
  });
  assert.equal(betaList.status, 200);
  assert.ok(Array.isArray(betaList.json()));
});

test('supervisor hot-swap holds concurrent requests across handover with zero 503s and updates current.json atomically', { timeout: 60000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mp-liveswap-sup-'));
  const childInstances = new Set();
  let supervisor;
  t.after(async () => {
    try {
      await supervisor?.close().catch(() => {});
      for (const s of childInstances) await s.close().catch(() => {});
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  const dataDir = path.join(dir, 'game');
  const controlDir = path.join(dir, 'control');
  const scratchRoot = path.join(dir, 'scratch');
  const multiPicker = {
    admission: 'invite-only',
    registryDir: path.join(dir, 'service', 'registry'),
    pickerRoot: path.join(dir, 'service', 'pickers'),
    tombstoneDir: path.join(dir, 'service', 'tombstones'),
  };
  await mkdir(controlDir, { recursive: true });
  await mkdir(scratchRoot, { recursive: true });
  const publicOriginFile = path.join(dir, 'public-origin');
  await writeFile(publicOriginFile, 'https://picker.example\n');

  // Seed a real bound store using createServer, then close it cleanly.
  const seed = await createServer({
    dataset: selectedDataset, dataDir,
    initialState: createGroupState([
      { id: 'actor1', name: 'Player One', unlocked: ['11825'] },
      { id: 'actor2', name: 'Player Two', unlocked: ['11569'] },
    ]),
    definitions, taskMap: {},
    host: '127.0.0.1', port: 0, loopbackPort: 0, loopbackRole: 'public',
    publicOrigin: 'https://picker.example', multiPicker, predictionPrewarm: false,
  });
  const token = seed.store.getAccessToken();
  await seed.close();
  await bindDatasetStorage(dataDir, selectedDataset);

  // Write two release configs (rel-a and rel-b) with an isolated temp coreRoot
  // so parallel test shards touching checkout files never trip assertSameRelease.
  const isolatedCore = path.join(dir, 'core');
  await mkdir(isolatedCore, { recursive: true });
  await writeFile(path.join(isolatedCore, 'marker.txt'), 'synthetic-release\n');
  async function writeRelease(name) {
    const relDir = path.join(dir, name);
    await mkdir(relDir, { recursive: true });
    const cfgPath = path.join(relDir, 'config.json');
    const cfgBytes = encode({
      schemaVersion: 1,
      datasetId: 'open-f2p',
      coreRoot: isolatedCore,
      dataDir,
      host: '127.0.0.1',
      port: 0,
      loopbackPort: 0,
      publicOriginFile,
      multiPicker,
    });
    await writeFile(cfgPath, cfgBytes);
    const pointerPath = path.join(relDir, 'pointer.json');
    await writeFile(pointerPath, encode({
      schemaVersion: 2,
      releaseId: name,
      config: { path: cfgPath, sha256: sha(cfgBytes) },
    }));
    return { pointerPath, cfgPath };
  }
  const relA = await writeRelease('rel-a');
  const relB = await writeRelease('rel-b');
  const currentPointer = path.join(dir, 'current.json');
  await writeFile(currentPointer, await readFile(relA.pointerPath));

  const socketPath = pipeOrSocket(dir);
  const settings = {
    service: 'chunk-picker.service',
    current: currentPointer,
    dataDir,
    controlDir,
    scratchRoot,
    backupDir: path.join(dir, 'backups'),
    minFreeBytes: 0,
    liveSwap: { socket: socketPath },
    multiPicker,
  };

  // Use lightweight in-process child handles backed by real createServer instances
  // so this test stays fast and low-RAM while exercising the real supervisor proxy,
  // hold queue, Unix/pipe control RPC, and multi-picker standby -> handover -> resume flow.
  function spawnInProcessChild() {
    let server, exited = false, releaseExit;
    const exitListeners = [];
    const exitPromise = new Promise(resolve => { releaseExit = resolve; });
    const handle = {
      pid: Math.floor(10000 + Math.random() * 50000),
      get exited() { return exited; },
      onExit(fn) { exitListeners.push(fn); },
      waitForExit() { return exitPromise; },
      async call(type, payload) {
        if (type === 'boot') {
          server = await createServer({
            dataset: selectedDataset, dataDir: payload.dataDir, definitions, taskMap: {},
            host: '127.0.0.1', port: 0, loopbackPort: 0, loopbackRole: 'public',
            publicOrigin: 'https://picker.example', multiPicker, predictionPrewarm: false,
            liveSwap: { standby: payload.standby, strict: payload.standby, version: payload.version },
          });
          await server.listen();
          childInstances.add(server);
          const info = server.store.getInfo();
          return {
            privatePort: server.address().port,
            publicPort: server.loopbackAddress().port,
            revision: info.revision,
            saveSchemaVersion: info.schemaVersion,
            version: payload.version,
            standby: payload.standby,
          };
        }
        if (type === 'freeze') return await server.freeze({ requireIdle: payload.requireIdle });
        if (type === 'activate') return await server.activate(payload.checkpoint);
        if (type === 'close') {
          if (server) { await server.close(); childInstances.delete(server); server = null; }
          exited = true;
          releaseExit({ code: 0, signal: null });
          for (const fn of exitListeners.splice(0)) fn(0, null);
          return { closed: true };
        }
        throw new Error(`Unexpected child call ${type}`);
      },
      kill() {
        if (!exited) {
          exited = true;
          void server?.close().catch(() => {});
          releaseExit({ code: 1, signal: 'SIGKILL' });
        }
      },
    };
    return handle;
  }
  const initialRelease = await readRelease(currentPointer, dataDir);
  const candidateRelease = await readRelease(relB.pointerPath, dataDir);
  let simulatedFreeBytes = 8 * 1024 ** 3;
  supervisor = await createLiveSwapSupervisor({
    settings,
    initialRelease,
    socketPath,
    spawnChild: spawnInProcessChild,
    memoryAvailable: async () => simulatedFreeBytes,
  });

  const privateOrigin = `http://127.0.0.1:${supervisor.address().port}`;
  const auth = { Authorization: `Bearer ${token}` };

  // Confirm initial health through supervisor proxy.
  const before = await httpRequest(privateOrigin, '/api/health', { headers: auth });
  assert.equal(before.status, 200);
  assert.match(before.json().version, /^rel-a-/);

  // Confirm low-memory refusal rejects prepare-standby cleanly and leaves active child untouched.
  simulatedFreeBytes = 512 * 1024 ** 2;
  await assert.rejects(
    callSupervisor(socketPath, 'prepare-standby', { candidatePointer: relB.pointerPath }),
    error => error.code === 'LIVE_SWAP_LOW_MEMORY',
  );
  assert.equal((await httpRequest(privateOrigin, '/api/health', { headers: auth })).status, 200);
  simulatedFreeBytes = 8 * 1024 ** 3;

  // Run deployServiceLiveSwap while firing concurrent GET and POST requests across the handover window!
  const concurrentReads = [];
  let concurrentWrite;
  const customSupervisorCall = async (sock, method, arg, opts) => {
    if (method === 'handover') {
      const handoverPromise = callSupervisor(sock, method, arg, opts);
      // Fire concurrent reads + a real mutation right as handover starts; supervisor holds and flushes them to rel-b!
      await new Promise(resolve => setTimeout(resolve, 15));
      for (let i = 0; i < 3; i++) {
        concurrentReads.push(httpRequest(privateOrigin, '/api/health', { headers: auth }));
      }
      concurrentWrite = httpRequest(privateOrigin, '/api/command', {
        method: 'POST', headers: auth,
        body: { expectedRevision: 0, command: { type: 'set-rule', ruleId: 'access.shared', value: false } },
      });
      return await handoverPromise;
    }
    return callSupervisor(sock, method, arg, opts);
  };

  const swapped = await deployServiceLiveSwap({
    settings,
    current: initialRelease,
    candidate: candidateRelease,
    argument: relB.pointerPath,
    candidateBinding: undefined,
    savedIdentityAdditions: [],
    controller: { stop: async () => { throw new Error('Hot-swap must not stop systemd unit'); }, start: async () => { throw new Error('Hot-swap must not restart systemd unit'); } },
    request: async () => ({ id: 'unused' }),
    capture: async () => {
      const snap = await mkdtemp(path.join(scratchRoot, 'snap-'));
      await writeFile(path.join(snap, 'registry.json'), await readFile(path.join(multiPicker.registryDir, 'registry.json')));
      return { serviceDir: snap, heldMs: 1, cleanup: () => rm(snap, { recursive: true, force: true }) };
    },
    check: async () => {},
    supervisorCall: customSupervisorCall,
    socketPath,
  });

  assert.equal(swapped.activated, true);
  assert.equal(swapped.liveSwap, true);
  assert.ok(swapped.totalHoldMs < 5000, `Expected fast handover, got ${swapped.totalHoldMs}ms`);

  // Every single request (reads AND write!) sent during the swap succeeded with 200 and zero 503s!
  const responses = await Promise.all(concurrentReads);
  assert.equal(responses.length, 3);
  for (const res of responses) {
    assert.equal(res.status, 200);
    assert.match(res.json().version, /^rel-b-/);
  }
  const writeResponse = await concurrentWrite;
  assert.equal(writeResponse.status, 200);
  assert.equal(writeResponse.json().state.revision, 1);

  // Verify current.json atomically flipped to rel-b and phase receipt recorded all live-swap phases.
  const currentAfter = await json(currentPointer);
  assert.equal(currentAfter.releaseId, 'rel-b');
  const receipt = await json(swapped.phaseReceipt);
  assert.equal(receipt.result, 'success');
  const phaseNames = receipt.phases.map(p => p.name);
  for (const required of ['online:copy', 'live-swap:standby', 'live-swap:handover', 'pointer', 'live-swap:resume']) {
    assert.ok(phaseNames.includes(required), `Missing phase ${required} in ${JSON.stringify(phaseNames)}`);
  }

  // Verify fallback returns { liveSwap: false } cleanly when no supervisor socket is listening.
  const missing = await deployServiceLiveSwap({
    settings,
    current: candidateRelease,
    candidate: initialRelease,
    argument: relA.pointerPath,
    socketPath: pipeOrSocket(dir),
  });
  assert.deepEqual(missing, { liveSwap: false });

  // Verify listener changes are rejected from hot-swap and routed to stopped fallback.
  const changedPortCfgPath = path.join(dir, 'rel-port', 'config.json');
  await mkdir(path.dirname(changedPortCfgPath), { recursive: true });
  const changedPortCfgBytes = encode({ ...candidateRelease.config, host: '127.0.0.2' });
  await writeFile(changedPortCfgPath, changedPortCfgBytes);
  const changedPortPointer = path.join(dir, 'rel-port', 'pointer.json');
  await writeFile(changedPortPointer, encode({ schemaVersion: 2, releaseId: 'rel-port', config: { path: changedPortCfgPath, sha256: sha(changedPortCfgBytes) } }));
  const changedPortRelease = await readRelease(changedPortPointer, dataDir);
  assert.deepEqual(await deployServiceLiveSwap({
    settings, current: candidateRelease, candidate: changedPortRelease, argument: changedPortPointer, socketPath,
  }), { liveSwap: false });
  await assert.rejects(
    callSupervisor(socketPath, 'prepare-standby', { candidatePointer: changedPortPointer }),
    error => error.code === 'LIVE_SWAP_LISTENER_CHANGED',
  );
});

test('unexpected active-child exit during standby warming closes supervisor and triggers recovery exit', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mp-liveswap-crash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'game');
  const multiPicker = {
    admission: 'invite-only',
    registryDir: path.join(dir, 'service', 'registry'),
    pickerRoot: path.join(dir, 'service', 'pickers'),
    tombstoneDir: path.join(dir, 'service', 'tombstones'),
  };
  await mkdir(dataDir, { recursive: true });
  const publicOriginFile = path.join(dir, 'public-origin');
  await writeFile(publicOriginFile, 'https://picker.example\n');
  const isolatedCore = path.join(dir, 'core');
  await mkdir(isolatedCore, { recursive: true });
  await writeFile(path.join(isolatedCore, 'marker.txt'), 'synthetic-release\n');
  const cfgPath = path.join(dir, 'config.json');
  const cfgBytes = encode({ schemaVersion: 1, datasetId: 'open-f2p', coreRoot: isolatedCore, dataDir, host: '127.0.0.1', port: 0, loopbackPort: 0, publicOriginFile, multiPicker });
  await writeFile(cfgPath, cfgBytes);
  const pointerPath = path.join(dir, 'pointer.json');
  await writeFile(pointerPath, encode({ schemaVersion: 2, releaseId: 'rel-a', config: { path: cfgPath, sha256: sha(cfgBytes) } }));
  const release = await readRelease(pointerPath, dataDir);

  let crashActive, releaseStandbyBoot, unexpectedExit = null;
  let spawnCount = 0;
  const supervisor = await createLiveSwapSupervisor({
    settings: { service: 'chunk-picker.service', current: pointerPath, dataDir, controlDir: path.join(dir, 'control'), scratchRoot: dir, backupDir: dir, liveSwap: true, multiPicker },
    initialRelease: release,
    socketPath: pipeOrSocket(dir),
    memoryAvailable: async () => 8 * 1024 ** 3,
    onUnexpectedExit: info => { unexpectedExit = info; },
    spawnChild() {
      const idx = ++spawnCount;
      let exited = false;
      const listeners = [];
      const triggerExit = (code = 1) => {
        if (exited) return;
        exited = true;
        for (const fn of listeners.splice(0)) fn(code, null);
      };
      if (idx === 1) crashActive = () => triggerExit(1);
      return {
        pid: 1000 + idx,
        get exited() { return exited; },
        onExit(fn) { listeners.push(fn); },
        waitForExit: async () => ({ code: 0, signal: null }),
        async call(type) {
          if (type === 'boot' && idx === 1) return { privatePort: 1, publicPort: 2, revision: 0, saveSchemaVersion: 1, version: 'rel-a', standby: false };
          if (type === 'boot' && idx === 2) {
            await new Promise(resolve => { releaseStandbyBoot = resolve; });
            return { privatePort: 3, publicPort: 4, revision: 0, saveSchemaVersion: 1, version: 'rel-b', standby: true };
          }
          return { closed: true };
        },
        kill() { triggerExit(1); },
      };
    },
  });
  t.after(() => supervisor.close());

  const warming = callSupervisor(supervisor.socketPath, 'prepare-standby', { candidatePointer: pointerPath }).catch(err => err);
  await new Promise(resolve => setTimeout(resolve, 25));
  crashActive();
  releaseStandbyBoot?.();
  await warming;
  for (let i = 0; i < 40 && !unexpectedExit; i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(unexpectedExit, 'supervisor must trigger unexpected-exit recovery when active child crashes during standby warming');
});

test('runServiceOperator deploy records previous-release.json and rollback hot-swaps back and forth while preserving saves', { timeout: 60000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mp-liveswap-rollback-'));
  const childInstances = new Set();
  let supervisor;
  t.after(async () => {
    try {
      await supervisor?.close().catch(() => {});
      for (const s of childInstances) await s.close().catch(() => {});
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  const dataDir = path.join(dir, 'game');
  const controlDir = path.join(dir, 'control');
  const scratchRoot = path.join(dir, 'scratch');
  const multiPicker = {
    admission: 'invite-only',
    registryDir: path.join(dir, 'service', 'registry'),
    pickerRoot: path.join(dir, 'service', 'pickers'),
    tombstoneDir: path.join(dir, 'service', 'tombstones'),
  };
  await mkdir(controlDir, { recursive: true });
  await mkdir(scratchRoot, { recursive: true });
  const publicOriginFile = path.join(dir, 'public-origin');
  await writeFile(publicOriginFile, 'https://picker.example\n');

  const seed = await createServer({
    dataset: selectedDataset, dataDir,
    initialState: createGroupState([
      { id: 'actor1', name: 'Player One', unlocked: ['11825'] },
      { id: 'actor2', name: 'Player Two', unlocked: ['11569'] },
    ]),
    definitions, taskMap: {},
    host: '127.0.0.1', port: 0, loopbackPort: 0, loopbackRole: 'public',
    publicOrigin: 'https://picker.example', multiPicker, predictionPrewarm: false,
  });
  const token = seed.store.getAccessToken();
  await seed.close();
  await bindDatasetStorage(dataDir, selectedDataset);

  async function writeRelease(name) {
    const relDir = path.join(dir, name);
    const coreDir = path.join(relDir, 'core');
    await mkdir(coreDir, { recursive: true });
    await writeFile(path.join(coreDir, 'marker.txt'), `release-${name}\n`);
    const cfgPath = path.join(relDir, 'config.json');
    const cfgBytes = encode({
      schemaVersion: 1,
      datasetId: 'open-f2p',
      coreRoot: coreDir,
      dataDir,
      host: '127.0.0.1',
      port: 0,
      loopbackPort: 0,
      publicOriginFile,
      multiPicker,
    });
    await writeFile(cfgPath, cfgBytes);
    const pointerPath = path.join(relDir, 'pointer.json');
    await writeFile(pointerPath, encode({
      schemaVersion: 2,
      releaseId: name,
      config: { path: cfgPath, sha256: sha(cfgBytes) },
    }));
    return { pointerPath, cfgPath };
  }
  const relA = await writeRelease('rel-a');
  const relB = await writeRelease('rel-b');
  const currentPointer = path.join(dir, 'current.json');
  await writeFile(currentPointer, await readFile(relA.pointerPath));

  const socketPath = pipeOrSocket(dir);
  const settings = {
    service: 'chunk-picker.service',
    current: currentPointer,
    dataDir,
    controlDir,
    scratchRoot,
    backupDir: path.join(dir, 'backups'),
    minFreeBytes: 0,
    liveSwap: { socket: socketPath },
    multiPicker,
  };

  function spawnInProcessChild() {
    let server, exited = false, releaseExit;
    const exitListeners = [];
    const exitPromise = new Promise(resolve => { releaseExit = resolve; });
    return {
      pid: Math.floor(10000 + Math.random() * 50000),
      get exited() { return exited; },
      onExit(fn) { exitListeners.push(fn); },
      waitForExit() { return exitPromise; },
      async call(type, payload) {
        if (type === 'boot') {
          server = await createServer({
            dataset: selectedDataset, dataDir: payload.dataDir, definitions, taskMap: {},
            host: '127.0.0.1', port: 0, loopbackPort: 0, loopbackRole: 'public',
            publicOrigin: 'https://picker.example', multiPicker, predictionPrewarm: false,
            liveSwap: { standby: payload.standby, strict: payload.standby, version: payload.version },
          });
          await server.listen();
          childInstances.add(server);
          const info = server.store.getInfo();
          return {
            privatePort: server.address().port,
            publicPort: server.loopbackAddress().port,
            revision: info.revision,
            saveSchemaVersion: info.schemaVersion,
            version: payload.version,
            standby: payload.standby,
          };
        }
        if (type === 'freeze') return await server.freeze({ requireIdle: payload.requireIdle });
        if (type === 'activate') return await server.activate(payload.checkpoint);
        if (type === 'close') {
          if (server) { await server.close(); childInstances.delete(server); server = null; }
          exited = true;
          releaseExit({ code: 0, signal: null });
          for (const fn of exitListeners.splice(0)) fn(0, null);
          return { closed: true };
        }
        throw new Error(`Unexpected child call ${type}`);
      },
      kill() {
        if (!exited) {
          exited = true;
          void server?.close().catch(() => {});
          releaseExit({ code: 1, signal: 'SIGKILL' });
        }
      },
    };
  }
  const initialRelease = await readRelease(currentPointer, dataDir);
  const candidateRelease = await readRelease(relB.pointerPath, dataDir);
  supervisor = await createLiveSwapSupervisor({
    settings,
    initialRelease,
    socketPath,
    spawnChild: spawnInProcessChild,
    memoryAvailable: async () => 8 * 1024 ** 3,
  });

  const privateOrigin = `http://127.0.0.1:${supervisor.address().port}`;
  const auth = { Authorization: `Bearer ${token}` };
  const activeController = {
    state: async () => ({ active: true, stopped: false }),
    stop: async () => { throw new Error('Hot-swap must not stop systemd'); },
    start: async () => { throw new Error('Hot-swap must not start systemd'); },
  };
  let checkCount = 0;
  const fakeCapture = async () => {
    const snap = await mkdtemp(path.join(scratchRoot, 'snap-'));
    const regBytes = await readFile(path.join(multiPicker.registryDir, 'registry.json'));
    await writeFile(path.join(snap, 'registry.json'), regBytes);
    const regDoc = JSON.parse(regBytes);
    for (const picker of regDoc.pickers ?? []) {
      const pDir = path.join(snap, 'pickers', picker.id);
      await mkdir(pDir, { recursive: true });
      for (const root of gameplayRoots) {
        if (await exists(path.join(dataDir, root))) await cp(path.join(dataDir, root), path.join(pDir, root), { recursive: true });
      }
      await writeFile(pDir + '.dataset.json', await readFile(dataDir + '.dataset.json'));
    }
    return { serviceDir: snap, heldMs: 1, cleanup: () => rm(snap, { recursive: true, force: true }) };
  };
  const fakeCheck = async () => { checkCount++; };

  // Refuses rollback before any previous release is recorded, without writing maintenance.json.
  await assert.rejects(
    runServiceOperator({
      settings, command: 'rollback', release: initialRelease, controller: activeController,
      request: async () => ({}), deployStopped: async () => assert.fail('must not deploy'),
      supervisorCall: callSupervisor, capture: fakeCapture, check: fakeCheck,
    }),
    error => error.code === 'OPERATOR_ACTION_REQUIRED' && /No previous release recorded/.test(error.message),
  );
  assert.equal(await exists(path.join(controlDir, 'maintenance.json')), false);

  // Deploy rel-a -> rel-b via runServiceOperator and verify previous-release.json is recorded.
  const receiptFile = path.join(dir, 'verified.json');
  await writeFile(receiptFile, encode({
    pointer: relB.pointerPath,
    candidateIdentity: candidateRelease.identity,
    previousPointerSha256: sha(initialRelease.pointerBytes),
    savedIdentityAdditionsReviewed: true,
    savedIdentityAdditions: [],
    savedIdentityAdditionsDigest: digestValue([]),
  }));
  const deployed = await runServiceOperator({
    settings, command: 'deploy', argument: relB.pointerPath, evidence: receiptFile,
    release: initialRelease, controller: activeController,
    request: async () => ({}), deployStopped: async () => assert.fail('expected hot-swap deploy'),
    supervisorCall: callSupervisor, capture: fakeCapture, check: fakeCheck,
  });
  assert.equal(deployed.liveSwap, true);
  assert.equal((await json(currentPointer)).releaseId, 'rel-b');
  const recorded = await json(path.join(controlDir, 'previous-release.json'));
  assert.equal(recorded.previousReleaseId, 'rel-a');
  assert.equal(recorded.deployedReleaseId, 'rel-b');
  assert.equal(recorded.previousPointer, path.resolve(relA.pointerPath));

  const prepare = release => runServiceOperator({
    settings, command: 'prepare-rollback', release, controller: activeController,
    request: async () => ({}), deployStopped: async () => assert.fail('preparation must not switch writers'),
    capture: fakeCapture, check: fakeCheck,
  });
  assert.equal((await prepare(await readRelease(currentPointer, dataDir))).prepared, true);
  assert.equal((await json(currentPointer)).releaseId, 'rel-b');
  assert.equal(await exists(path.join(controlDir, 'maintenance.json')), false);

  // Write a save mutation while running rel-b.
  const writeOnB = await httpRequest(privateOrigin, '/api/command', {
    method: 'POST', headers: auth,
    body: { expectedRevision: 0, command: { type: 'set-rule', ruleId: 'access.shared', value: false } },
  });
  assert.equal(writeOnB.status, 200);
  assert.equal(writeOnB.json().state.revision, 1);

  // Refuses explicit rollback to the currently active release.
  const currentB = await readRelease(currentPointer, dataDir);
  await assert.rejects(
    runServiceOperator({
      settings, command: 'rollback', argument: relB.pointerPath, release: currentB, controller: activeController,
      request: async () => ({}), deployStopped: async () => assert.fail('must not deploy'),
      supervisorCall: callSupervisor, capture: fakeCapture, check: fakeCheck,
    }),
    error => error.code === 'OPERATOR_ACTION_REQUIRED' && /already the active release/.test(error.message),
  );
  assert.equal(await exists(path.join(controlDir, 'maintenance.json')), false);

  // Rollback with NO argument automatically hot-swaps back to rel-a and preserves the rel-b save!
  const checksBeforeRollback = checkCount;
  const rolledBack = await runServiceOperator({
    settings, command: 'rollback', release: currentB, controller: activeController,
    request: async () => ({}), deployStopped: async () => assert.fail('expected hot-swap rollback'),
    supervisorCall: callSupervisor, capture: fakeCapture, check: fakeCheck,
  });
  assert.equal(rolledBack.rolledBack, true);
  assert.equal(rolledBack.fromReleaseId, 'rel-b');
  assert.equal(rolledBack.toReleaseId, 'rel-a');
  assert.equal(rolledBack.liveSwap, true);
  assert.equal(rolledBack.preparedRollback, undefined, 'a write since rehearsal forces a fresh precheck');
  assert.ok(checkCount > checksBeforeRollback, 'rollback must run compatibility checks');
  assert.equal((await json(currentPointer)).releaseId, 'rel-a');
  assert.equal(await exists(path.join(controlDir, 'maintenance.json')), false);

  const healthA = await httpRequest(privateOrigin, '/api/health', { headers: auth });
  assert.equal(healthA.status, 200);
  assert.match(healthA.json().version, /^rel-a-/);
  assert.equal(healthA.json().revision, 1, 'save written on rel-b must remain intact after rollback to rel-a');

  // previous-release.json now points back to rel-b, so running rollback again flips cleanly forward.
  const recordedAfter = await json(path.join(controlDir, 'previous-release.json'));
  assert.equal(recordedAfter.previousReleaseId, 'rel-b');
  assert.equal(recordedAfter.deployedReleaseId, 'rel-a');
  const currentA = await readRelease(currentPointer, dataDir);
  assert.equal((await prepare(currentA)).warmed, true);
  const status = await callSupervisor(socketPath, 'status', {});
  assert.equal(status.rollbackStandby, true);
  assert.equal(status.swapping, false);
  assert.equal(status.holding, false);
  const file = preparationPath(settings);
  const proof = await json(file);
  const match = () => matchingPreparation(settings, currentA, currentB, proof.toolsIdentity);
  assert.ok(await match());
  assert.equal(await matchingPreparation(settings, currentB, currentA, proof.toolsIdentity), null);
  assert.equal(await matchingPreparation(settings, currentA, currentB, 'different-tools'), null);
  for (const change of [{ at: 0 }, { at: Date.now() + 60000 }, { version: 99 }, { digest: 'invalid' }]) {
    await writeFile(file, encode({ ...proof, ...change }));
    assert.equal(await match(), null);
  }
  await writeFile(file, '{');
  assert.equal(await match(), null);
  await writeFile(file, encode(proof));
  const binding = await readFile(dataDir + '.dataset.json');
  await writeFile(dataDir + '.dataset.json', Buffer.concat([binding, Buffer.from('\n')]));
  try { assert.equal(await match(), null, 'a different dataset binding invalidates a rehearsal'); }
  finally { await writeFile(dataDir + '.dataset.json', binding); }
  const checked = checkCount;
  const began = performance.now();
  const rolledForward = await runServiceOperator({
    settings, command: 'rollback', release: currentA, controller: activeController,
    request: async () => ({}), deployStopped: async () => assert.fail('expected hot-swap roll-forward'),
    supervisorCall: callSupervisor, capture: fakeCapture, check: fakeCheck,
  });
  assert.equal(rolledForward.fromReleaseId, 'rel-a');
  t.diagnostic(`Prepared synthetic rollback: ${Math.round(performance.now() - began)} ms, traffic held ${rolledForward.totalHoldMs} ms`);
  assert.equal(rolledForward.preparedRollback, true);
  assert.equal(rolledForward.reusedStandby, true);
  assert.equal((await callSupervisor(socketPath, 'status', {})).rollbackStandby, false);
  assert.equal(checkCount, checked, 'unchanged saves reuse the rehearsal');
  assert.equal(rolledForward.toReleaseId, 'rel-b');
  assert.equal((await httpRequest(privateOrigin, '/api/health', { headers: auth })).json().revision, 1);

  // A rehearsal can finish between a journaled save and idle compaction.
  // Freeze folds the journal into state.json without another player edit.
  const journaled = await httpRequest(privateOrigin, '/api/command', {
    method: 'POST', headers: auth,
    body: { expectedRevision: 1, command: { type: 'set-rule', ruleId: 'access.shared', value: true } },
  });
  assert.equal(journaled.status, 200);
  const journal = path.join(dataDir, 'state.journal');
  assert.equal(await exists(journal), true);
  await prepare(currentB);
  assert.equal(await exists(journal), true);
  const checksWithJournal = checkCount;
  const afterJournal = await runServiceOperator({
    settings, command: 'rollback', release: currentB, controller: activeController,
    request: async () => ({}), deployStopped: async () => assert.fail('expected hot-swap after fresh checks'),
    supervisorCall: callSupervisor, capture: fakeCapture, check: fakeCheck,
  });
  assert.equal(afterJournal.liveSwap, true);
  assert.equal(afterJournal.preparedRollback, undefined);
  assert.ok(checkCount > checksWithJournal);
  assert.equal(await exists(journal), false);
  assert.equal((await json(currentPointer)).releaseId, 'rel-a');
  assert.equal((await httpRequest(privateOrigin, '/api/health', { headers: auth })).json().revision, 2);
  assert.equal(await exists(path.join(controlDir, 'maintenance.json')), false);

  // Tampering with previous-release.json makes default rollback fail closed without touching maintenance.json.
  const latest = await json(path.join(controlDir, 'previous-release.json'));
  await writeFile(path.join(controlDir, 'previous-release.json'), encode({ ...latest, deployedPointerSha256: '0'.repeat(64) }));
  await assert.rejects(
    runServiceOperator({
      settings, command: 'rollback', release: await readRelease(currentPointer, dataDir), controller: activeController,
      request: async () => ({}), deployStopped: async () => assert.fail('must not deploy'),
      supervisorCall: callSupervisor, capture: fakeCapture, check: fakeCheck,
    }),
    error => error.code === 'OPERATOR_ACTION_REQUIRED' && /Current pointer changed/.test(error.message),
  );
  assert.equal(await exists(path.join(controlDir, 'maintenance.json')), false);
});

test('rollback falls back to stopped deploy for pre-hot-swap targets and crashed/stopped services', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mp-liveswap-rb-fallback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'game');
  const controlDir = path.join(dir, 'control');
  const scratchRoot = path.join(dir, 'scratch');
  const multiPicker = {
    admission: 'invite-only',
    registryDir: path.join(dir, 'service', 'registry'),
    pickerRoot: path.join(dir, 'service', 'pickers'),
    tombstoneDir: path.join(dir, 'service', 'tombstones'),
  };
  await mkdir(controlDir, { recursive: true });
  await mkdir(scratchRoot, { recursive: true });
  await mkdir(multiPicker.registryDir, { recursive: true });
  await mkdir(multiPicker.pickerRoot, { recursive: true });
  await mkdir(multiPicker.tombstoneDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, 'state.json'), encode({ format: 'rs3-chunk-picker', state: { members: [] } }));
  await writeFile(dataDir + '.dataset.json', encode({ datasetId: 'open-f2p' }));
  const reg = await openRegistry({ ...multiPicker, legacyDir: dataDir });
  await reg.close();
  const publicOriginFile = path.join(dir, 'public-origin');
  await writeFile(publicOriginFile, 'https://picker.example\n');

  async function writeCoreRelease(name, modern) {
    const relDir = path.join(dir, name);
    const appDir = path.join(relDir, 'core', 'app');
    await mkdir(appDir, { recursive: true });
    await writeFile(path.join(appDir, 'server.mjs'), modern ? 'export function createServer({ liveSwap }) {}\n' : 'export function createServer() {}\n');
    await writeFile(path.join(appDir, 'picker-router.mjs'), modern ? 'export function createPickerRouter() { return { async freeze() {} }; }\n' : 'export function createPickerRouter() { return {}; }\n');
    const cfgPath = path.join(relDir, 'config.json');
    const cfgBytes = encode({
      schemaVersion: 1, datasetId: 'open-f2p', coreRoot: path.join(relDir, 'core'),
      dataDir, host: '127.0.0.1', port: 0, loopbackPort: 0, publicOriginFile, multiPicker,
    });
    await writeFile(cfgPath, cfgBytes);
    const pointerPath = path.join(relDir, 'pointer.json');
    await writeFile(pointerPath, encode({ schemaVersion: 2, releaseId: name, config: { path: cfgPath, sha256: sha(cfgBytes) } }));
    return { pointerPath, release: await readRelease(pointerPath, dataDir) };
  }

  const legacy = await writeCoreRelease('rel-legacy', false);
  const modern = await writeCoreRelease('rel-modern', true);
  assert.equal(await supportsLiveSwapCore(legacy.release), false);
  assert.equal(await supportsLiveSwapCore(modern.release), true);

  const currentPointer = path.join(dir, 'current.json');
  await writeFile(currentPointer, await readFile(modern.pointerPath));
  const settings = {
    service: 'chunk-picker.service', current: currentPointer, dataDir, controlDir, scratchRoot,
    backupDir: path.join(dir, 'backups'), minFreeBytes: 0, liveSwap: true, multiPicker,
  };

  // A target without group invitation admissions would ignore their rows, so
  // rolling back to it drops them; a target that reads them keeps them.
  const admissionFile = path.join(multiPicker.registryDir, 'group-invite-admissions.json');
  const admissionBytes = encode({ schemaVersion: 1, invites: [] });
  await writeFile(admissionFile, admissionBytes);

  // Case 1: Service is stopped/crashed (wasActive === false) -> rollback runs stopped deploy directly with restartOnFailure=false.
  const deployCalls = [];
  const stoppedResult = await runServiceOperator({
    settings,
    command: 'rollback',
    argument: legacy.pointerPath,
    release: await readRelease(currentPointer, dataDir),
    controller: { state: async () => ({ active: false, stopped: true }), stop: async () => {}, start: async () => {} },
    request: async () => assert.fail('stopped rollback must not call online HTTP request'),
    deployStopped: async opts => {
      deployCalls.push({ restartOnFailure: opts.restartOnFailure, to: opts.candidate.pointer.releaseId });
      await writeFile(currentPointer, opts.candidate.pointerBytes);
      return { activated: true };
    },
    supervisorCall: async () => assert.fail('stopped rollback must not call live-swap supervisor'),
  });
  assert.equal(stoppedResult.rolledBack, true);
  assert.equal(stoppedResult.fromReleaseId, 'rel-modern');
  assert.equal(stoppedResult.toReleaseId, 'rel-legacy');
  assert.deepEqual(deployCalls, [{ restartOnFailure: false, to: 'rel-legacy' }]);
  assert.equal((await json(path.join(controlDir, 'previous-release.json'))).previousReleaseId, 'rel-modern');
  assert.equal(stoppedResult.groupInviteAdmissions, 'cleared');
  assert.equal(await exists(admissionFile), false);
  await mkdir(path.join(dir, 'rel-legacy', 'core', 'app', 'storage'), { recursive: true });
  await writeFile(path.join(dir, 'rel-legacy', 'core', 'app', 'storage', 'group-invite-admissions.mjs'), 'export {};\n');
  await writeFile(admissionFile, admissionBytes);

  // Case 2: Service is active on rel-modern, rolling back to pre-hot-swap rel-legacy -> skips hot-swap and uses online-prechecked deployStopped!
  await writeFile(currentPointer, await readFile(modern.pointerPath));
  deployCalls.length = 0;
  let supervisorCalled = false;
  const activeFallback = await runServiceOperator({
    settings,
    command: 'rollback',
    argument: legacy.pointerPath,
    release: await readRelease(currentPointer, dataDir),
    controller: { state: async () => ({ active: true, stopped: false }), stop: async () => {}, start: async () => {} },
    request: async () => ({}),
    capture: async () => {
      const snap = await mkdtemp(path.join(scratchRoot, 'snap-'));
      await writeFile(path.join(snap, 'registry.json'), await readFile(path.join(multiPicker.registryDir, 'registry.json')));
      return { serviceDir: snap, heldMs: 1, cleanup: () => rm(snap, { recursive: true, force: true }) };
    },
    deployStopped: async opts => {
      deployCalls.push({ restartOnFailure: opts.restartOnFailure, to: opts.candidate.pointer.releaseId, hasTimings: Boolean(opts.timings) });
      await writeFile(currentPointer, opts.candidate.pointerBytes);
      return { activated: true };
    },
    supervisorCall: async () => { supervisorCalled = true; throw new Error('must not call supervisor for pre-hot-swap target'); },
  });
  assert.equal(supervisorCalled, false);
  assert.equal(activeFallback.rolledBack, true);
  assert.equal(activeFallback.toReleaseId, 'rel-legacy');
  assert.equal(activeFallback.groupInviteAdmissions, undefined);
  assert.equal(await readFile(admissionFile, 'utf8'), admissionBytes);
  assert.deepEqual(deployCalls, [{ restartOnFailure: true, to: 'rel-legacy', hasTimings: true }]);
  assert.equal(await exists(path.join(controlDir, 'release-window.json')), false, 'planned release window must be cleaned up after stopped rollback');
});

test('serviceOperation health skips while a live operation.lock runs (offhost/review) and still fails on dead or overlong locks', { timeout: 15000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mp-health-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const controlDir = path.join(dir, 'control');
  await mkdir(controlDir, { recursive: true });
  const settings = { controlDir };
  const lockFile = path.join(controlDir, 'operation.lock');

  // While exclusive(operation.lock) is held by a live process (like offhost-backup or review),
  // multi-picker health skips cleanly without failing or alerting.
  await exclusive(lockFile, async () => {
    const skipped = await serviceOperation(settings, 'health', () => assert.fail('health must skip while live operation.lock is held'));
    assert.deepEqual(skipped, { skipped: true });
  });

  // If the live lock has been held longer than 30 minutes, health MUST alert (OPERATOR_LOCK_LONG_HELD).
  await exclusive(lockFile, async () => {
    const past = new Date(Date.now() - 31 * 60000);
    await utimes(lockFile, past, past);
    await assert.rejects(
      serviceOperation(settings, 'health', () => assert.fail()),
      error => error.code === 'OPERATOR_LOCK_LONG_HELD',
    );
  });

  // A dead/abandoned operation.lock (non-existent PID) MUST still fail health so real abandoned locks alert.
  await writeFile(lockFile, encode({ pid: 900000001, startedAt: new Date().toISOString(), processIdentity: '00000000-0000-4000-8000-000000000000:1' }));
  await assert.rejects(
    serviceOperation(settings, 'health', () => assert.fail()),
    /Unverifiable operator evidence/,
  );
  await rm(lockFile, { force: true });
});

test('stopped service deploy/rollback publishes a bounded release-window.json during planned stop and cleans it up in finally', { timeout: 20000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mp-release-win-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'game');
  const controlDir = path.join(dir, 'control');
  const scratchRoot = path.join(dir, 'scratch');
  const multiPicker = {
    admission: 'invite-only',
    registryDir: path.join(dir, 'service', 'registry'),
    pickerRoot: path.join(dir, 'service', 'pickers'),
    tombstoneDir: path.join(dir, 'service', 'tombstones'),
  };
  await mkdir(controlDir, { recursive: true });
  await mkdir(scratchRoot, { recursive: true });
  await mkdir(multiPicker.registryDir, { recursive: true });
  await mkdir(multiPicker.pickerRoot, { recursive: true });
  await mkdir(multiPicker.tombstoneDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, 'state.json'), encode({ format: 'rs3-chunk-picker', state: { members: [] } }));
  await writeFile(dataDir + '.dataset.json', encode({ datasetId: 'open-f2p' }));
  const reg = await openRegistry({ ...multiPicker, legacyDir: dataDir });
  await reg.close();
  const publicOriginFile = path.join(dir, 'public-origin');
  await writeFile(publicOriginFile, 'https://picker.example\n');

  async function writeRel(name) {
    const relDir = path.join(dir, name);
    const coreDir = path.join(relDir, 'core');
    await mkdir(coreDir, { recursive: true });
    await writeFile(path.join(coreDir, 'marker.txt'), `${name}\n`);
    const cfgPath = path.join(relDir, 'config.json');
    const cfgBytes = encode({ schemaVersion: 1, datasetId: 'open-f2p', coreRoot: coreDir, dataDir, host: '127.0.0.1', port: 0, loopbackPort: 0, publicOriginFile, multiPicker });
    await writeFile(cfgPath, cfgBytes);
    const pointerPath = path.join(relDir, 'pointer.json');
    await writeFile(pointerPath, encode({ schemaVersion: 2, releaseId: name, config: { path: cfgPath, sha256: sha(cfgBytes) } }));
    return pointerPath;
  }
  const relA = await writeRel('rel-a');
  const relB = await writeRel('rel-b');
  const currentPointer = path.join(dir, 'current.json');
  await writeFile(currentPointer, await readFile(relB));
  const settings = { service: 'chunk-picker.service', current: currentPointer, dataDir, controlDir, scratchRoot, backupDir: path.join(dir, 'backups'), minFreeBytes: 0, liveSwap: false, multiPicker };
  const windowFile = path.join(controlDir, 'release-window.json');

  let observedWindow = null;
  await runServiceOperator({
    settings,
    command: 'rollback',
    argument: relA,
    release: await readRelease(currentPointer, dataDir),
    controller: { state: async () => ({ active: false, stopped: true }), stop: async () => {}, start: async () => {} },
    request: async () => ({}),
    deployStopped: async opts => {
      observedWindow = await json(windowFile);
      assert.equal(releaseWindow(observedWindow, Date.now()), true, 'release-window.json must be active during stopped deploy');
      await writeFile(currentPointer, opts.candidate.pointerBytes);
      return { activated: true };
    },
  });
  assert.ok(observedWindow);
  assert.equal(await exists(windowFile), false, 'release-window.json must be removed after deploy finishes');

  // If deployStopped throws, release-window.json is still removed so real failures alert immediately.
  await writeFile(currentPointer, await readFile(relB));
  await assert.rejects(runServiceOperator({
    settings,
    command: 'rollback',
    argument: relA,
    release: await readRelease(currentPointer, dataDir),
    controller: { state: async () => ({ active: false, stopped: true }), stop: async () => {}, start: async () => {} },
    request: async () => ({}),
    deployStopped: async () => {
      assert.equal(await exists(windowFile), true);
      throw new Error('simulated deploy failure');
    },
  }), /simulated deploy failure/);
  assert.equal(await exists(windowFile), false, 'release-window.json must be removed even when deploy fails');
});
