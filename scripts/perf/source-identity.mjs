// Which code a receipt measured. A label says what the run was meant to be;
// the source hash says what actually ran: a SHA-256 over the working-tree bytes
// of every tracked file under the measured paths, plus the commit and whether
// those files differed from it.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const MEASURED_PATHS = Object.freeze(['app', 'scripts/perf']);

const git = (root, args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

/**
 * Pure: SHA-256 over sorted (path, bytes) pairs. Paths use forward slashes and
 * each entry is length-prefixed, so a rename or a moved byte changes the hash.
 */
export function hashFiles(entries) {
  const hash = createHash('sha256');
  for (const { file, bytes } of [...entries].sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0)) {
    const name = Buffer.from(file.replaceAll('\\', '/'));
    const size = Buffer.alloc(16); size.writeBigUInt64BE(BigInt(name.length), 0); size.writeBigUInt64BE(BigInt(bytes.length), 8);
    hash.update(size); hash.update(name); hash.update(bytes);
  }
  return hash.digest('hex');
}

/**
 * { commit, dirty, sourceSha256, paths, files } for the measured paths, or
 * { error } when git is unavailable. Line endings are hashed as checked out.
 */
export function sourceIdentity({ root = ROOT, paths = MEASURED_PATHS } = {}) {
  try {
    const commit = git(root, ['rev-parse', 'HEAD']).trim();
    const files = git(root, ['ls-files', '-z', '--', ...paths]).split('\0').filter(Boolean);
    const dirty = git(root, ['status', '--porcelain', '--untracked-files=no', '--', ...paths]).trim().length > 0;
    const entries = files.map(file => { try { return { file, bytes: readFileSync(path.join(root, file)) }; } catch { return { file, bytes: Buffer.from('<missing>') }; } });
    return { commit, dirty, sourceSha256: hashFiles(entries), paths: [...paths], files: files.length };
  } catch (error) {
    return { error: String(error?.message ?? error).slice(0, 120) };
  }
}
