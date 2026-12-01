import { openApplication } from './runtime.mjs';

let started, app, closing = false;

function reply(message) {
  if (typeof process.send === 'function' && process.connected) process.send(message);
}

async function handle(command) {
  if (command.type === 'boot') {
    const { config, dataDir, standby = false, version } = command;
    started = await openApplication(config, dataDir, {
      host: '127.0.0.1', port: 0, loopbackPort: 0,
      liveSwap: standby ? { standby: true, strict: true, version } : { standby: false, strict: false, version },
    });
    app = await started.ready;
    started.server?.once('close', () => {
      if (closing) return;
      closing = true;
      void started.close().catch(() => {}).finally(() => {
        if (process.connected) process.disconnect();
        process.exit(0);
      });
    });
    const info = app.store.getInfo();
    return {
      privatePort: started.address().port,
      publicPort: started.loopbackAddress().port,
      revision: info.revision,
      saveSchemaVersion: info.schemaVersion,
      version: version ?? null,
      standby: Boolean(standby),
    };
  }
  if (command.type === 'freeze') {
    if (!app) throw Object.assign(new Error('Child is not ready.'), { code: 'LIVE_SWAP_NOT_READY' });
    return await app.freeze({ requireIdle: command.requireIdle === true });
  }
  if (command.type === 'activate') {
    if (!app) throw Object.assign(new Error('Child is not ready.'), { code: 'LIVE_SWAP_NOT_READY' });
    return await app.activate(command.checkpoint);
  }
  if (command.type === 'close') {
    closing = true;
    await started?.close();
    return { closed: true };
  }
  throw Object.assign(new Error('Unknown child command.'), { code: 'LIVE_SWAP_UNKNOWN_COMMAND' });
}

let queue = Promise.resolve();
process.on('message', command => {
  if (!command || typeof command !== 'object' || !Number.isSafeInteger(command.id)) return;
  queue = queue.then(async () => {
    try {
      const value = await handle(command);
      reply({ id: command.id, ok: true, value });
      if (command.type === 'close') {
        if (process.connected) process.disconnect();
        process.exit(0);
      }
    } catch (error) {
      reply({ id: command.id, ok: false, code: error?.code ?? 'LIVE_SWAP_CHILD_ERROR', message: error?.message ?? 'Child operation failed.' });
    }
  });
});

const shutdown = async () => {
  if (closing) return;
  closing = true;
  try { await started?.close(); } finally { process.exit(0); }
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
process.once('disconnect', shutdown);
