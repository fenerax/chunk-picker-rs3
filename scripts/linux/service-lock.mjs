import path from 'node:path';
import { hostname } from 'node:os';
import { lstat, readFile, rm } from 'node:fs/promises';
import { lockRegistry } from '../../app/storage/registry-lock.mjs';
import { atomic, directory, encode, exists, noLinks } from './files.mjs';
import { processIdentity } from './start-check.mjs';

const HEALTH_MAX_LOCK_AGE_MS = 1800000;

async function isLiveLockOwner(previous) {
  if (!previous || typeof previous !== 'object') return false;
  if (!Number.isSafeInteger(previous.pid) || previous.pid < 1) return false;
  if (typeof previous.processIdentity === 'string') {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}:\d+$/.test(previous.processIdentity)) return false;
    try { return await processIdentity(previous.pid) === previous.processIdentity; }
    catch { return false; }
  }
  if (previous.host === hostname() || (process.platform !== 'linux' && previous.processIdentity === null)) {
    try { process.kill(previous.pid, 0); return true; }
    catch (error) { return error.code !== 'ESRCH'; }
  }
  return false;
}

// The existing registry lock supplies a kernel mutex and provably-dead local
// owner recovery. Use a separate control namespace, never a restorable registry.
// The ordinary operation.lock remains the existing systemd start-permit input.
export async function serviceOperation(settings, command, work) {
  const guardRoot = path.join(settings.controlDir, 'service-operation');
  await directory(guardRoot);
  let release;
  try { release = await lockRegistry(guardRoot); }
  catch (error) { if (command === 'health' && error.code === 'REGISTRY_LOCKED') return { skipped: true }; throw error; }
  const file = path.join(settings.controlDir, 'operation.lock');
  let owned;
  try {
    if (await exists(file)) {
      let info, raw;
      try {
        await noLinks(file);
        info = await lstat(file);
        raw = await readFile(file, 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT' && command === 'health') return { skipped: true };
        throw error;
      }
      if (command === 'health') {
        if (Date.now() - info.mtimeMs > HEALTH_MAX_LOCK_AGE_MS) {
          throw Object.assign(new Error('Operator lock held for over 30 minutes; inspect privately.'), { code: 'OPERATOR_LOCK_LONG_HELD' });
        }
        let previous;
        try { previous = JSON.parse(raw); } catch { previous = null; }
        if (await isLiveLockOwner(previous)) return { skipped: true };
        throw new Error('Unverifiable operator evidence; inspect privately.');
      }
      const previous = JSON.parse(raw);
      if (!['restore', 'quarantine-release', 'tools-switch-recover'].includes(command) || previous.host !== hostname() || !Number.isSafeInteger(previous.pid) || previous.pid < 1) throw new Error('Unverifiable operator evidence; inspect privately.');
      try { process.kill(previous.pid, 0); throw new Error('Operator evidence still has a live owner.'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
      await rm(file);
    }
    owned = encode({ pid: process.pid, host: hostname(), startedAt: new Date().toISOString() });
    await atomic(file, owned);
    return await work();
  } finally {
    try { if (owned && await readFile(file, 'utf8') === owned) await rm(file); }
    finally { await release(); }
  }
}
