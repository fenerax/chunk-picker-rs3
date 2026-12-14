import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { chmod, mkdir, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { exists } from './files.mjs';
import { currentGameplay } from './prepared-rollback.mjs';
import { assertOperatorService, readRelease } from './runtime.mjs';
import { clientAddress, isPrivateClient } from '../../app/security/request.mjs';

const CHILD_SCRIPT = fileURLToPath(new URL('./live-swap-child.mjs', import.meta.url));
const DEFAULT_MIN_FREE_BYTES = 2 * 1024 ** 3;
const DEFAULT_HOLD_TIMEOUT_MS = 15000;
const DEFAULT_BOOT_TIMEOUT_MS = 180000;
const DEFAULT_RPC_TIMEOUT_MS = 30000;

export function defaultSupervisorSocket(settings) {
  if (typeof settings?.liveSwap === 'object' && settings.liveSwap?.socket) return settings.liveSwap.socket;
  if (settings?.liveSwapSocket) return settings.liveSwapSocket;
  if (process.env.RS3_SUPERVISOR_SOCKET) return process.env.RS3_SUPERVISOR_SOCKET;
  if (process.env.RUNTIME_DIRECTORY) return path.join(process.env.RUNTIME_DIRECTORY, 'supervisor.sock');
  if (process.platform === 'linux') return '/run/chunk-picker/supervisor.sock';
  return path.join(path.dirname(settings.dataDir), 'live-swap', 'supervisor.sock');
}

export async function supportsLiveSwapCore(release) {
  const serverFile = path.join(release.config.coreRoot, 'app', 'server.mjs');
  const routerFile = path.join(release.config.coreRoot, 'app', 'picker-router.mjs');
  const [hasServer, hasRouter] = await Promise.all([exists(serverFile), exists(routerFile)]);
  if (!hasServer && !hasRouter) return true;
  if (!hasServer || !hasRouter) return false;
  const [serverSource, routerSource] = await Promise.all([readFile(serverFile, 'utf8'), readFile(routerFile, 'utf8')]);
  return serverSource.includes('liveSwap') && routerSource.includes('async freeze(');
}

export async function availableMemoryBytes() {
  if (process.platform === 'linux') {
    try {
      const meminfo = await readFile('/proc/meminfo', 'utf8');
      const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
      if (match) return Number(match[1]) * 1024;
    } catch {}
  }
  return os.freemem();
}

export function callSupervisor(socketPath, method, argument = {}, { timeoutMs = 240000 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false, buffer = '';
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err); else resolve(value);
    };
    const socket = net.createConnection(socketPath);
    const timer = setTimeout(() => finish(Object.assign(new Error('Supervisor control timed out.'), { code: 'LIVE_SWAP_CONTROL_TIMEOUT' })), timeoutMs);
    socket.setEncoding('utf8');
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ method, argument })}\n`);
    });
    socket.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 256 * 1024) return finish(Object.assign(new Error('Supervisor response too large.'), { code: 'LIVE_SWAP_CONTROL_SIZE' }));
      const nl = buffer.indexOf('\n');
      if (nl < 0) return;
      try {
        const parsed = JSON.parse(buffer.slice(0, nl));
        if (parsed.ok) finish(null, parsed.value);
        else finish(Object.assign(new Error(parsed.message ?? 'Supervisor refused.'), { code: parsed.code ?? 'LIVE_SWAP_REFUSED', oldClosed: parsed.oldClosed === true }));
      } catch (error) { finish(error); }
    });
    socket.once('error', error => finish(Object.assign(new Error(error.message), { code: error.code ?? 'LIVE_SWAP_CONTROL_ERROR' })));
    socket.once('close', () => finish(Object.assign(new Error('Supervisor closed connection.'), { code: 'LIVE_SWAP_CONTROL_CLOSED' })));
  });
}

function defaultSpawnChild() {
  const execArgv = process.execArgv.filter(arg => arg !== '--eval' && arg !== '-e');
  const child = fork(CHILD_SCRIPT, [], {
    execArgv,
    env: process.env,
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  let nextId = 1;
  const pending = new Map();
  let exited = false, exitCode = null, exitSignal = null;
  const exitWaiters = [];
  child.on('message', message => {
    if (!message || !Number.isSafeInteger(message.id)) return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok) entry.resolve(message.value);
    else entry.reject(Object.assign(new Error(message.message ?? 'Child failed.'), { code: message.code ?? 'LIVE_SWAP_CHILD_ERROR' }));
  });
  child.once('exit', (code, signal) => {
    exited = true; exitCode = code; exitSignal = signal;
    for (const [id, entry] of pending) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(Object.assign(new Error(`Child exited (${code ?? signal}).`), { code: 'LIVE_SWAP_CHILD_EXITED' }));
    }
    for (const resolve of exitWaiters.splice(0)) resolve({ code, signal });
  });
  return {
    get pid() { return child.pid; },
    get exited() { return exited; },
    onExit(handler) { child.once('exit', handler); },
    waitForExit(timeoutMs = 10000) {
      if (exited) return Promise.resolve({ code: exitCode, signal: exitSignal });
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Object.assign(new Error('Child exit timed out.'), { code: 'LIVE_SWAP_EXIT_TIMEOUT' })), timeoutMs);
        exitWaiters.push(result => { clearTimeout(timer); resolve(result); });
      });
    },
    call(type, payload = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
      if (exited || !child.connected) return Promise.reject(Object.assign(new Error('Child is not connected.'), { code: 'LIVE_SWAP_CHILD_EXITED' }));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Object.assign(new Error(`Child ${type} timed out.`), { code: 'LIVE_SWAP_RPC_TIMEOUT' }));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        child.send({ id, type, ...payload });
      });
    },
    kill(signal = 'SIGKILL') {
      if (!exited) try { child.kill(signal); } catch {}
    },
  };
}

function forwardHeadersForLane(request, lane, boundHost) {
  const headers = { ...request.headers };
  if (lane === 'public') return headers;
  const peer = clientAddress(request.socket?.remoteAddress);
  const bound = clientAddress(boundHost);
  const peerTrustedProxy = peer === '127.0.0.1' || peer === '::1' || (!!bound && isPrivateClient(bound) && peer === bound);
  if (!peerTrustedProxy) {
    delete headers['x-forwarded-for'];
    delete headers['x-forwarded-proto'];
    delete headers['x-forwarded-host'];
  }
  if (peer && !('x-forwarded-for' in headers)) headers['x-forwarded-for'] = peer;
  if (request.socket?.encrypted && !('x-forwarded-proto' in headers)) headers['x-forwarded-proto'] = 'https';
  return headers;
}

function respondBusy(request, response) {
  if (response.headersSent || response.destroyed) return;
  response.writeHead(503, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'Retry-After': '1',
    Connection: 'close',
  });
  response.end(request.method === 'HEAD' ? undefined : '{"code":"PICKER_UPDATING","message":"The picker is updating. Try again in a moment."}');
}

async function waitStorageLocksReleased(settings, timeoutMs = 5000) {
  const locks = [
    path.join(settings.dataDir, 'store.lock'),
    ...(settings.multiPicker ? [path.join(settings.multiPicker.registryDir, 'registry.lock')] : []),
  ];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const stillPresent = await Promise.all(locks.map(file => exists(file)));
    if (stillPresent.every(found => !found)) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw Object.assign(new Error('Storage locks did not release before activation.'), { code: 'LIVE_SWAP_LOCK_HELD' });
}

export async function createLiveSwapSupervisor({
  settings,
  initialRelease,
  socketPath = defaultSupervisorSocket(settings),
  spawnChild = defaultSpawnChild,
  memoryAvailable = availableMemoryBytes,
  minFreeBytes = DEFAULT_MIN_FREE_BYTES,
  holdTimeoutMs = DEFAULT_HOLD_TIMEOUT_MS,
  bootTimeoutMs = DEFAULT_BOOT_TIMEOUT_MS,
  onUnexpectedExit,
} = {}) {
  const bindHost = initialRelease.config.host;
  const privatePort = initialRelease.config.port;
  const publicPort = initialRelease.config.loopbackPort;

  let active = null; // { child, release, privatePort, publicPort, version, revision, saveSchemaVersion }
  let standby = null; // { child, release, privatePort, publicPort, version, revision, saveSchemaVersion }
  let warmingChild = null;
  let holding = false, freezeStartedMs = null, swapping = false, closingOldForHandover = false, closed = false;
  let activeRequests = 0;
  const heldQueue = [];
  const clientSockets = new Set();
  const controlSockets = new Set();
  const upstreamRequests = new Set();

  function proxyRequest(request, response, lane) {
    if (closed || !active) { respondBusy(request, response); return; }
    const targetPort = lane === 'public' ? active.publicPort : active.privatePort;
    activeRequests++;
    let done = false;
    const finish = () => { if (!done) { done = true; activeRequests--; } };
    const upstream = http.request({
      host: '127.0.0.1',
      port: targetPort,
      agent: false,
      method: request.method,
      path: request.url,
      headers: forwardHeadersForLane(request, lane, bindHost),
    }, upstreamResponse => {
      if (response.destroyed) { upstreamResponse.destroy(); finish(); return; }
      response.writeHead(upstreamResponse.statusCode, upstreamResponse.headers);
      if (typeof response.flushHeaders === 'function') response.flushHeaders();
      upstreamResponse.pipe(response);
      upstreamResponse.once('end', finish);
      upstreamResponse.once('error', () => { response.destroy(); finish(); });
    });
    upstreamRequests.add(upstream);
    upstream.once('close', () => { upstreamRequests.delete(upstream); finish(); });
    upstream.once('error', () => {
      if (!response.headersSent) respondBusy(request, response);
      else response.destroy();
      finish();
    });
    request.once('aborted', () => upstream.destroy());
    response.once('close', () => { if (!response.writableEnded) upstream.destroy(); finish(); });
    request.pipe(upstream);
  }

  function flushHeldQueue() {
    while (heldQueue.length) {
      const item = heldQueue.shift();
      clearTimeout(item.timer);
      if (item.cancelled || item.request.destroyed || item.response.destroyed) continue;
      proxyRequest(item.request, item.response, item.lane);
    }
  }

  function rejectHeldQueue() {
    while (heldQueue.length) {
      const item = heldQueue.shift();
      clearTimeout(item.timer);
      if (!item.cancelled) respondBusy(item.request, item.response);
    }
  }

  function handleIngress(request, response, lane) {
    if (closed || (!active && !holding)) { respondBusy(request, response); return; }
    if (holding) {
      const item = { request, response, lane, cancelled: false, timer: null };
      const cancel = () => { item.cancelled = true; clearTimeout(item.timer); };
      request.once('aborted', cancel);
      response.once('close', cancel);
      item.timer = setTimeout(() => {
        if (item.cancelled) return;
        item.cancelled = true;
        const idx = heldQueue.indexOf(item);
        if (idx >= 0) heldQueue.splice(idx, 1);
        respondBusy(request, response);
      }, holdTimeoutMs);
      heldQueue.push(item);
      return;
    }
    proxyRequest(request, response, lane);
  }

  function makeServer(lane) {
    const server = http.createServer({ maxHeaderSize: http.maxHeaderSize }, (req, res) => handleIngress(req, res, lane));
    server.requestTimeout = 0;
    server.headersTimeout = 60000;
    server.on('connection', socket => {
      clientSockets.add(socket);
      socket.once('close', () => clientSockets.delete(socket));
    });
    return server;
  }

  const privateServer = makeServer('private');
  const publicServer = makeServer('public');
  const bindServer = (server, port, host) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });

  async function bootChild(release, { isStandby }) {
    const child = spawnChild();
    if (isStandby) warmingChild = child;
    const version = `${release.pointer.releaseId ?? 'release'}-${release.identity.slice(0, 12)}`;
    try {
      const booted = await child.call('boot', {
        config: release.config,
        dataDir: settings.dataDir,
        standby: isStandby,
        version,
      }, bootTimeoutMs);
      if (isStandby && warmingChild === child) warmingChild = null;
      return {
        child,
        release,
        privatePort: booted.privatePort,
        publicPort: booted.publicPort,
        version: booted.version ?? version,
        revision: booted.revision,
        saveSchemaVersion: booted.saveSchemaVersion,
      };
    } catch (error) {
      if (isStandby && warmingChild === child) warmingChild = null;
      child.kill('SIGKILL');
      throw error;
    }
  }

  function watchActiveChild(slot) {
    const onExit = (code, signal) => {
      if (closed || active !== slot || closingOldForHandover) return;
      void supervisor.close().finally(() => {
        if (typeof onUnexpectedExit === 'function') onUnexpectedExit({ code, signal });
        else process.exit(code || 1);
      });
    };
    if (slot.child.exited) {
      setImmediate(() => onExit(1, null));
      return;
    }
    slot.child.onExit(onExit);
  }

  let controlQueue = Promise.resolve();
  // A rehearsed child has never held the writer lock. Keep it separate from
  // an in-flight swap so it cannot hold traffic or accept a commit command.
  let reserve, reserveTimer;
  function takeReserve() {
    clearTimeout(reserveTimer);
    const slot = reserve;
    reserve = undefined;
    return slot;
  }
  function discardReserve() {
    const slot = takeReserve();
    if (slot && !slot.child.exited) slot.child.kill('SIGKILL');
  }
  async function handleControl(method, argument = {}) {
    if (method === 'status') {
      return {
        pid: process.pid,
        activeReleaseId: active?.release.pointer.releaseId ?? null,
        activeIdentity: active?.release.identity ?? null,
        preparedRollbackVersion: 1,
        rollbackStandby: Boolean(reserve && !reserve.child.exited),
        activeVersion: active?.version ?? null,
        childPid: active?.child.pid ?? null,
        standbyPid: standby?.child.pid ?? null,
        holding,
        swapping,
        activeRequests,
        memoryFreeBytes: await memoryAvailable(),
      };
    }
    if (method === 'warm-rollback') {
      if (argument.current !== active?.release.identity || !argument.candidate) throw new Error('Rollback release changed.');
      discardReserve();
      const result = await handleControl('prepare-standby', { candidatePointer: argument.candidatePointer });
      reserve = standby;
      standby = null;
      swapping = false;
      if (reserve.release.identity !== argument.candidate || closed) {
        discardReserve();
        throw new Error('Rollback candidate changed during preparation.');
      }
      reserveTimer = setTimeout(discardReserve, 30 * 60 * 1000);
      reserveTimer.unref();
      return result;
    }
    if (method === 'prepare-standby') {
      if (swapping || standby) throw Object.assign(new Error('A hot-swap is already in progress.'), { code: 'LIVE_SWAP_IN_PROGRESS' });
      if (!active) throw Object.assign(new Error('No active child is running.'), { code: 'LIVE_SWAP_NO_ACTIVE' });
      if (reserve && argument.checkedCandidate === reserve.release.identity && !reserve.child.exited) {
        // The operator has just rehashed both releases and matched the rehearsal.
        standby = takeReserve();
        swapping = true;
        return { standbyPid: standby.child.pid, standbyMs: 0, reusedStandby: true };
      }
      discardReserve();
      const freeBytes = await memoryAvailable();
      if (freeBytes < minFreeBytes) {
        throw Object.assign(new Error(`Insufficient free memory for hot-swap (${Math.round(freeBytes / 1024 ** 2)} MiB free).`), { code: 'LIVE_SWAP_LOW_MEMORY' });
      }
      const candidate = await readRelease(argument.candidatePointer, settings.dataDir);
      assertOperatorService(settings, candidate);
      if (candidate.config.host !== bindHost || candidate.config.port !== privatePort || candidate.config.loopbackPort !== publicPort) {
        throw Object.assign(new Error('Hot-swap requires unchanged listener bindings.'), { code: 'LIVE_SWAP_LISTENER_CHANGED' });
      }
      if (!(await supportsLiveSwapCore(candidate))) {
        throw Object.assign(new Error('Candidate release does not support hot-swap.'), { code: 'LIVE_SWAP_UNSUPPORTED_CORE' });
      }
      swapping = true;
      const startedAt = performance.now();
      try {
        const prepared = await bootChild(candidate, { isStandby: true });
        if (!Number.isInteger(active.saveSchemaVersion) || prepared.saveSchemaVersion !== active.saveSchemaVersion) {
          prepared.child.kill('SIGKILL');
          throw Object.assign(new Error('Hot-swap requires matching save schema versions.'), { code: 'LIVE_SWAP_SCHEMA' });
        }
        standby = prepared;
        return {
          standbyPid: prepared.child.pid,
          version: prepared.version,
          revision: prepared.revision,
          saveSchemaVersion: prepared.saveSchemaVersion,
          standbyMs: Math.round(performance.now() - startedAt),
        };
      } catch (error) {
        swapping = false;
        throw error;
      }
    }
    if (method === 'handover') {
      if (!swapping || !standby || !active) throw Object.assign(new Error('No prepared standby to activate.'), { code: 'LIVE_SWAP_NO_STANDBY' });
      const oldSlot = active;
      const nextSlot = standby;
      holding = true;
      freezeStartedMs = performance.now();
      let oldFrozen = false, oldClosed = false;
      try {
        const freezeStart = performance.now();
        const checkpoint = await oldSlot.child.call('freeze', { requireIdle: argument.requireIdle === true }, 10000);
        const freezeMs = Math.round(performance.now() - freezeStart);
        oldFrozen = true;
        closingOldForHandover = true;
        const closeStart = performance.now();
        await oldSlot.child.call('close', {}, 30000);
        await oldSlot.child.waitForExit(15000);
        oldClosed = true;
        await waitStorageLocksReleased(settings, 5000);
        if (argument.checkedGameplay !== undefined && (argument.checkedCandidate !== nextSlot.release.identity ||
            (await currentGameplay(settings)).digest !== argument.checkedGameplay)) {
          throw Object.assign(new Error('Save or release changed during prepared handover.'), { code: 'LIVE_SWAP_PROOF_CHANGED' });
        }
        const closeMs = Math.round(performance.now() - closeStart);
        const activateStart = performance.now();
        const activated = await nextSlot.child.call('activate', { checkpoint }, 15000);
        const activateMs = Math.round(performance.now() - activateStart);
        if (activated.revision !== checkpoint.revision) {
          throw Object.assign(new Error('Activated standby revision mismatch.'), { code: 'LIVE_SWAP_REVISION_MISMATCH' });
        }
        nextSlot.revision = activated.revision;
        return {
          checkpoint,
          activated,
          freezeMs,
          closeMs,
          activateMs,
          freezeElapsedMs: Math.round(performance.now() - freezeStartedMs),
        };
      } catch (error) {
        const recoverableFreeze = !oldFrozen && ['LIVE_SWAP_BUSY', 'LIVE_SWAP_DRAIN_TIMEOUT', 'STORE_JOURNAL_NOT_COMPACTED'].includes(error?.code);
        if (recoverableFreeze && !oldSlot.child.exited) {
          // Old child explicitly refused freeze and restored admission: discard standby and resume immediately.
          closingOldForHandover = false;
          nextSlot.child.kill('SIGKILL');
          standby = null;
          swapping = false;
          holding = false;
          freezeStartedMs = null;
          flushHeldQueue();
        } else {
          // Old child already froze or closed: never resume a frozen writer; clean up disposable standby
          // and ask the old writer to drain gracefully via SIGTERM (never SIGKILL) while operator recovers.
          oldClosed = true;
          nextSlot.child.kill('SIGTERM');
          if (!oldSlot.child.exited) oldSlot.child.kill('SIGTERM');
          standby = null;
        }
        throw Object.assign(error, { oldClosed });
      }
    }
    if (method === 'commit-resume') {
      if (!swapping || !standby) throw Object.assign(new Error('No activated standby to commit.'), { code: 'LIVE_SWAP_NO_STANDBY' });
      if (standby.child.exited) {
        standby = null;
        swapping = false;
        closingOldForHandover = false;
        setImmediate(() => {
          void supervisor.close().finally(() => {
            if (typeof onUnexpectedExit === 'function') onUnexpectedExit({ code: 1, signal: null });
            else process.exit(1);
          });
        });
        throw Object.assign(new Error('Activated standby exited before commit-resume.'), { code: 'LIVE_SWAP_CHILD_EXITED', oldClosed: true });
      }
      active = standby;
      standby = null;
      swapping = false;
      closingOldForHandover = false;
      const totalHoldMs = freezeStartedMs == null ? 0 : Math.round(performance.now() - freezeStartedMs);
      freezeStartedMs = null;
      holding = false;
      watchActiveChild(active);
      flushHeldQueue();
      return {
        activeReleaseId: active.release.pointer.releaseId ?? null,
        activeVersion: active.version,
        childPid: active.child.pid,
        revision: active.revision,
        totalHoldMs,
      };
    }
    if (method === 'abort-standby') {
      if (standby) {
        try { await standby.child.call('close', {}, 5000); } catch {}
        standby.child.kill('SIGKILL');
        standby = null;
      }
      swapping = false;
      closingOldForHandover = false;
      if (active && !active.child.exited) {
        holding = false;
        freezeStartedMs = null;
        flushHeldQueue();
        return { aborted: true, activeIntact: true };
      }
      // Active child is dead: do not stay alive holding traffic; exit so systemd restarts cleanly.
      setImmediate(() => {
        void supervisor.close().finally(() => {
          if (typeof onUnexpectedExit === 'function') onUnexpectedExit({ code: 1, signal: null });
          else process.exit(1);
        });
      });
      return { aborted: true, activeIntact: false };
    }
    throw Object.assign(new Error('Unknown supervisor command.'), { code: 'LIVE_SWAP_UNKNOWN_METHOD' });
  }

  let controlServer;
  try {
    await bindServer(privateServer, privatePort, bindHost);
    await bindServer(publicServer, publicPort, '127.0.0.1');
    active = await bootChild(initialRelease, { isStandby: false });
    watchActiveChild(active);
    flushHeldQueue();

    if (!socketPath.startsWith('\\\\.\\pipe\\')) {
      await mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
      await rm(socketPath, { force: true });
    }
    controlServer = net.createServer(socket => {
      controlSockets.add(socket);
      socket.once('close', () => controlSockets.delete(socket));
      socket.setEncoding('utf8');
      let input = '';
      socket.on('data', chunk => {
        input += chunk;
        if (input.length > 256 * 1024) { socket.destroy(); return; }
        for (;;) {
          const nl = input.indexOf('\n');
          if (nl < 0) break;
          const line = input.slice(0, nl);
          input = input.slice(nl + 1);
          controlQueue = controlQueue.then(async () => {
            try {
              const req = JSON.parse(line);
              const value = await handleControl(req.method, req.argument);
              if (!socket.destroyed) socket.write(`${JSON.stringify({ ok: true, value })}\n`);
            } catch (error) {
              if (!socket.destroyed) {
                socket.write(`${JSON.stringify({ ok: false, code: error?.code ?? 'LIVE_SWAP_ERROR', message: error?.message ?? 'Supervisor error.', oldClosed: error?.oldClosed === true })}\n`);
              }
            }
          });
        }
      });
    });
    await new Promise((resolve, reject) => {
      controlServer.once('error', reject);
      controlServer.listen(socketPath, () => { controlServer.off('error', reject); resolve(); });
    });
    if (!socketPath.startsWith('\\\\.\\pipe\\')) {
      await chmod(socketPath, 0o600).catch(() => {});
    }
  } catch (error) {
    closed = true;
    rejectHeldQueue();
    active?.child.kill('SIGKILL');
    standby?.child.kill('SIGKILL');
    for (const s of clientSockets) s.destroy();
    await Promise.all([privateServer, publicServer, controlServer].filter(Boolean).map(s => new Promise(r => s.close(r))));
    throw error;
  }

  const supervisor = {
    socketPath,
    address: () => privateServer.address(),
    loopbackAddress: () => publicServer.address(),
    async close() {
      if (closed) return;
      closed = true;
      rejectHeldQueue();
      discardReserve();
      for (const req of upstreamRequests) req.destroy();
      for (const sock of clientSockets) sock.destroy();
      for (const sock of controlSockets) sock.destroy();
      warmingChild?.kill('SIGKILL');
      warmingChild = null;
      const closeChildren = [];
      if (standby) {
        // Disposable standby holds no writer lock; bound its shutdown tightly.
        closeChildren.push((standby.child.exited ? Promise.resolve() : standby.child.call('close', {}, 15000))
          .catch(() => {}).finally(() => standby.child.kill('SIGKILL')));
      }
      if (active && !active.child.exited) {
        // Active writer must drain gracefully without SIGKILL, matching systemd TimeoutStopSec=120 / SendSIGKILL=no.
        closeChildren.push(active.child.call('close', {}, 110000)
          .catch(() => { if (!active.child.exited) active.child.kill('SIGTERM'); })
          .then(() => active.child.waitForExit(110000).catch(() => {})));
      }
      await Promise.all([
        ...closeChildren,
        ...[privateServer, publicServer, controlServer].filter(Boolean).map(s => new Promise(r => s.close(r))),
      ]);
      if (!socketPath.startsWith('\\\\.\\pipe\\')) await rm(socketPath, { force: true }).catch(() => {});
    },
  };
  return supervisor;
}
