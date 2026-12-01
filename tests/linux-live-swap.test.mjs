// @test dataset=open-f2p
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.RS3_DATASET = 'open-f2p';
const { createServer } = await import('../app/server.mjs');
const { selectedDataset } = await import('../app/dataset-runtime.mjs');
const { createGroupState } = await import('../app/core/state.mjs');
const { bindDatasetStorage } = await import('../app/dataset-binding.mjs');
const { createLiveSwapSupervisor, callSupervisor } = await import('../scripts/linux/live-swap-supervisor.mjs');
const { deployServiceLiveSwap } = await import('../scripts/linux/service-operator.mjs');
const { encode, sha, json } = await import('../scripts/linux/files.mjs');
const { readRelease } = await import('../scripts/linux/runtime.mjs');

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
  t.after(() => rm(dir, { recursive: true, force: true }));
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

  const serverA = await createServer({
    dataset: selectedDataset, dataDir, initialState, definitions, taskMap: {},
    host: '127.0.0.1', port: 0, loopbackPort: 0, loopbackRole: 'public',
    publicOrigin: 'https://picker.example', multiPicker, predictionPrewarm: false,
    liveSwap: { standby: false, strict: false, version: 'rel-a' },
  });
  t.after(() => serverA.close().catch(() => {}));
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
  const serverB = await createServer({
    dataset: selectedDataset, dataDir, definitions, taskMap: {},
    host: '127.0.0.1', port: 0, loopbackPort: 0, loopbackRole: 'public',
    publicOrigin: 'https://picker.example', multiPicker, predictionPrewarm: false,
    liveSwap: { standby: true, strict: true, version: 'rel-b' },
  });
  t.after(() => serverB.close().catch(() => {}));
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
  const childInstances = new Set();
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
  t.after(async () => { for (const s of childInstances) await s.close().catch(() => {}); });

  const initialRelease = await readRelease(currentPointer, dataDir);
  const candidateRelease = await readRelease(relB.pointerPath, dataDir);
  let simulatedFreeBytes = 8 * 1024 ** 3;
  const supervisor = await createLiveSwapSupervisor({
    settings,
    initialRelease,
    socketPath,
    spawnChild: spawnInProcessChild,
    memoryAvailable: async () => simulatedFreeBytes,
  });
  t.after(() => supervisor.close());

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
