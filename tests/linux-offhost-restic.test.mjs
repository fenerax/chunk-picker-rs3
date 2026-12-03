import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { chmod, mkdir, writeFile, mkdtemp, readdir, rm, stat, readFile, open } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { offhostFixture, assertPayloadClosure, serviceOffhostFixture } from './helpers/offhost.mjs';
import { offhostBackup, offhostCheck } from '../scripts/linux/offhost-backup.mjs';
import { realOffhostFixture, realResticAvailable } from './helpers/offhost-restic.mjs';
import { verifyBackup } from '../scripts/linux/recovery.mjs';
import { retentionArgs, verifyRestic, resticArgs, guardedRestic, resticTempBound, resticPackLimit, executeRestic,
  resticTempBudget, windowsRepackBudget, redactedResticTail } from '../scripts/linux/restic.mjs';
const execute = promisify(execFile);

test('real Linux restic uploads and restores an ordinary service ledger and rebuild closure', { skip: process.platform !== 'linux' }, async t => {
  const f = await realOffhostFixture(t, serviceOffhostFixture);
  assert.deepEqual(await offhostBackup({ ...f, config: {}, ping: async () => {} }), { uploaded: false, alreadyOffsite: true });
  const points = JSON.parse(await f.run(['snapshots', '--json', '--tag', 'chunk-picker']));
  assert.equal(points.length, 1);
  const download = path.join(f.dir, 'download'); await mkdir(download);
  await f.run(['restore', points[0].id, '--target', download, '--verify'], { useCache: false });
  const stage = path.join(download, path.relative(path.parse(f.settings.scratchRoot).root, path.join(f.settings.scratchRoot, 'offhost-stage')));
  const manifest = await verifyBackup(path.join(stage, 'snapshot'));
  assert.equal(manifest.format, 'picker-service-recovery-v2'); assert.equal(manifest.pickers.length, 2);
  const { verifyRecoveryBundle } = await import('../scripts/linux/recovery-bundle.mjs');
  await verifyRecoveryBundle(path.join(stage, 'rebuild'), manifest.releasePointerSha256);
});

async function temporary(t) {
  const base = fileURLToPath(new URL('../.local/restic-budget-tests/', import.meta.url)); await mkdir(base, { recursive: true });
  const dir = await mkdtemp(path.join(base, 'run-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir;
}
test('restic pack concurrency and kernel-enforced temp bound are pinned', () => {
  const args = resticArgs(['backup', '/synthetic']);
  assert(args.includes('b2.connections=1')); assert(args.includes('--read-concurrency'));
  assert.equal(args[args.indexOf('--pack-size') + 1], '16');
  assert.equal(resticTempBound, 6 * resticPackLimit + 1024 ** 2);
  for (const command of [['prune'], ['forget', '--prune']]) {
    const args = resticArgs(command);
    assert(args.includes('b2.connections=2')); assert(args.includes('local.connections=2'));
    assert.equal(resticTempBudget(command), 7 * resticPackLimit + 1024 ** 2);
  }
  const checkArgs = resticArgs(['check']);
  assert(checkArgs.includes('b2.connections=5')); assert(checkArgs.includes('local.connections=5'));
  assert.equal(resticTempBudget(['check']), 10 * resticPackLimit + 1024 ** 2);
});
test('temp admission refuses reserve shortfall before launch and cleans on success, failure and cancellation', async t => {
  const root = await temporary(t);
  for (const failure of ['space', 'process', 'abort', 'none']) {
    let launched = false; const controller = new AbortController();
    const promise = guardedRestic({ root, reserve: 1234, binary: '/synthetic', args: ['backup'], env: {}, signal: controller.signal,
      check: async (dir, bytes, reserve) => { assert(dir.startsWith(root)); assert.equal(bytes, resticTempBound); assert.equal(reserve, 1234); if (failure === 'space') throw Error('space'); },
      execute: async (_binary, args, { env, signal }) => {
        launched = true; assert(env.TMPDIR.startsWith(root)); assert.equal(env.GOMAXPROCS, '1');
        await writeFile(path.join(env.TMPDIR, 'pack'), 'synthetic');
        if (failure === 'process') throw Error('process');
        if (failure === 'abort') { controller.abort(); assert(signal.aborted); throw Error('abort'); }
        return 'receipt';
      } });
    if (failure === 'none') assert.equal(await promise, 'receipt'); else await assert.rejects(promise);
    assert.equal(launched, failure !== 'space'); assert.deepEqual(await readdir(root), []);
  }
});
test('reserve watcher cancels upload and waits for termination before removing private packs', async t => {
  const root = await temporary(t); let checks = 0, stopped = false;
  await assert.rejects(guardedRestic({ root, reserve: 1, args: ['backup'], env: {}, intervalMs: 5,
    check: async () => { if (++checks > 1) throw Error('reserve'); },
    execute: async (_binary, _args, { env, signal }) => {
      const aborted = signal.aborted ? Promise.resolve() : new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      await writeFile(path.join(env.TMPDIR, 'pack'), 'synthetic');
      await aborted;
      assert((await readdir(env.TMPDIR)).includes('pack')); stopped = true; throw Error('killed');
    } }));
  assert(stopped); assert.deepEqual(await readdir(root), []);
});

test('private temp and cache override inherited paths and oversized PC packs cancel before cleanup', async t => {
  const root = await temporary(t); let stopped = false;
  await assert.rejects(guardedRestic({ root, reserve: 0, args: ['forget'], intervalMs: 5,
    env: { TMPDIR: 'untrusted', TEMP: 'untrusted', TMP: 'untrusted', RESTIC_CACHE_DIR: 'untrusted' },
    execute: async (_binary, args, { env, signal }) => {
      const aborted = signal.aborted ? Promise.resolve() : new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      assert.equal(env.TEMP, env.TMPDIR); assert.equal(env.TMP, env.TMPDIR);
      assert.equal(env.RESTIC_CACHE_DIR, path.join(env.TMPDIR, 'cache')); assert(args.includes('--no-cache'));
      const pack = await open(path.join(env.TMPDIR, 'pack'), 'w');
      try { await pack.truncate(resticPackLimit + 1); } finally { await pack.close(); }
      await aborted;
      assert((await readdir(env.TMPDIR)).includes('pack')); stopped = true;
    } }));
  assert(stopped); assert.deepEqual(await readdir(root), []);
});

test('restore pins its snapshot and admits destination bytes plus temp envelope and reserve before writing', async t => {
  for (const failure of ['space', 'size', 'none']) {
    const root = await temporary(t), destination = path.join(root, 'destination'), id = 'a'.repeat(64), calls = [];
    const size = 40 * 1024 ** 2;
    const pending = guardedRestic({ root, reserve: 1234, args: ['restore', 'latest', '--target', destination], env: {},
      check: async (dir, bytes, reserve) => {
        assert.equal(reserve, 1234);
        if (dir === destination) {
          assert.equal(bytes, size + resticTempBound);
          if (failure === 'space') throw Error('destination space');
        }
      },
      execute: async (_binary, args, options) => {
        const command = args.find(arg => ['restore', 'snapshots', 'stats'].includes(arg)); calls.push(command);
        assert(!options.packProducing);
        if (command === 'snapshots') return JSON.stringify([{ id }]);
        assert(args.includes(id)); assert(!args.includes('latest'));
        if (command === 'stats') return JSON.stringify({ total_size: failure === 'size' ? -1 : size });
        return 'restored';
      } });
    if (failure === 'none') assert.equal(await pending, 'restored'); else await assert.rejects(pending);
    assert.deepEqual(calls, failure === 'none' ? ['snapshots', 'stats', 'restore'] : ['snapshots', 'stats']);
  }
});

test('only pack-producing commands request the kernel file limit', async t => {
  const root = await temporary(t);
  for (const [args, limited] of [[['backup'], true], [['prune'], true], [['init'], true], [['check'], true],
    [['forget', '--prune'], true], [['forget'], false], [['snapshots'], false], [['stats'], false]]) {
    await guardedRestic({ root, reserve: 0, args, env: {}, platform: 'linux', execute: async (_binary, _args, options) => {
      assert.equal(options.packProducing, limited);
    } });
  }
});

test('Windows prune admits the full worst-case repack before mutation, failing closed on size or space', async t => {
  const stats = { total_size: 40 * 1024 ** 2, total_uncompressed_size: 80 * 1024 ** 2, total_blob_count: 20 };
  const worst = windowsRepackBudget(stats, ['forget', '--prune']);
  assert(worst.pack > stats.total_uncompressed_size);
  assert.equal(worst.budget, 7 * worst.pack + 1024 ** 2);
  for (const failure of ['space', 'stats', 'none']) {
    const root = await temporary(t), calls = []; let admitted = false;
    const pending = guardedRestic({ root, reserve: 1024 ** 3, args: ['forget', '--prune'], env: {}, platform: 'win32',
      check: async (_dir, bytes, reserve) => {
        assert.equal(reserve, 1024 ** 3);
        if (bytes === worst.budget) { if (failure === 'space') throw Error('space'); admitted = true; }
        else assert.equal(bytes, resticTempBudget(['forget', '--prune']));
      },
      execute: async (_binary, args, { env }) => {
        if (args.includes('stats')) { calls.push('stats'); assert(args.includes('raw-data'));
          return JSON.stringify(failure === 'stats' ? { total_size: -1 } : stats); }
        calls.push('forget'); assert(admitted); assert(args.includes('b2.connections=2'));
        // Oversized input blobs are covered by admission, not a sampled 32 MiB assumption.
        const pack = await open(path.join(env.TMPDIR, 'pack'), 'wx');
        try { await pack.truncate(resticPackLimit + 1); } finally { await pack.close(); }
      } });
    if (failure === 'none') await pending; else await assert.rejects(pending);
    assert.deepEqual(calls, failure === 'none' ? ['stats', 'forget'] : ['stats']);
    assert.deepEqual(await readdir(root), []);
  }
});

function resticBypass(source) {
  return /\bresticArgs\b/.test(source)
    || /\bexecuteRestic\s*\(/.test(source)
    || /\b(?:spawn|spawnSync|execFile|execFileSync|execute|run|repositoryRun)\s*\(\s*['"][^'"]*\brestic(?:\.exe)?['"]/.test(source)
    || /from ['"][^'"]*\/restic\.mjs['"]/.test(source)
      && /\b(?:spawn|spawnSync|execFile|execFileSync|execute|run|repositoryRun)\s*\(\s*(?:binary|file)\b/.test(source);
}
test('all script restic spawns and argument policies stay inside the guard', async () => {
  const scripts = fileURLToPath(new URL('../scripts/', import.meta.url)), bypasses = [];
  for (const name of await readdir(scripts, { recursive: true })) {
    if (!name.endsWith('.mjs') || name.replaceAll('\\', '/') === 'linux/restic.mjs') continue;
    if (resticBypass(await readFile(path.join(scripts, name), 'utf8'))) bypasses.push(name);
  }
  assert.deepEqual(bypasses, []);
  // Exercise the detector against both reviewed bypass shapes and a direct spawn.
  assert(resticBypass("execute('/usr/local/bin/restic', resticArgs(args), { env })"));
  assert(resticBypass("import { verifyRestic } from '../linux/restic.mjs'; repositoryRun(binary, args, env)"));
  assert(resticBypass("spawn('restic', ['check'])"));
  assert(resticBypass('executeRestic(binary, args, options)'));
});
test('kernel ceiling rejects oversized packs and abort waits for the owned process to close', { skip: process.platform !== 'linux' }, async t => {
  const root = await temporary(t), signal = new AbortController();
  const pack = path.join(root, 'pack');
  // The first write may return a short count; the next write at the ceiling
  // must fail. Verify both the failure and the exact kernel-enforced size.
  await assert.rejects(executeRestic('/usr/bin/python3', ['-c', `f=open(${JSON.stringify(pack)}, 'wb', buffering=0); f.write(b'x' * ${resticPackLimit + 1}); f.write(b'x')`], { env: { PATH: '/usr/bin:/bin' }, signal: signal.signal, packProducing: true }));
  assert.equal((await stat(pack)).size, resticPackLimit);
  const pending = executeRestic('/usr/bin/python3', ['-c', 'import time;time.sleep(60)'], { env: {}, signal: signal.signal });
  signal.abort(); await assert.rejects(pending);
});

test('restic executor launches and cancels the owned child on the current platform', async () => {
  const env = { PATH: process.env.PATH, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
  assert.equal(await executeRestic(process.execPath, ['-e', "process.stdout.write('synthetic-receipt')"], { env }), 'synthetic-receipt');
  const controller = new AbortController();
  const pending = executeRestic(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env, signal: controller.signal });
  controller.abort(); await assert.rejects(pending);
});
test('real pinned restic encrypts, checks, restores the full snapshot and rebuild bundle, then prunes locally', { skip: process.platform !== 'linux' }, async t => {
  await verifyRestic(); // CI installs the reviewed binary; absence is a failure.
  const f = await offhostFixture(t), local = path.join(f.dir, 'local'); await mkdir(local);
  const password = path.join(local, 'password'); await writeFile(password, 'synthetic-local-repository-only', { mode: 0o600 });
  const env = { PATH: '/usr/bin:/bin', HOME: local, TZ: 'UTC', RESTIC_REPOSITORY: path.join(local, 'repository'),
    RESTIC_PASSWORD_FILE: password, RESTIC_CACHE_DIR: path.join(local, 'cache') };
  const run = async (args, options = {}) => guardedRestic({ root: path.join(local, 'temp'), reserve: 0,
    binary: '/usr/local/bin/restic', args, env, ...options });
  await run(['init']); await offhostBackup({ ...f, config: {}, run, ping: async () => false });
  await run(['check', '--read-data']);
  const snapshots = JSON.parse(await run(['snapshots', '--json'])); assert.equal(snapshots.length, 1);
  assert(Math.abs(Date.parse(snapshots[0].time) - Date.parse(f.snapshotAt)) < 1000);
  const restored = path.join(local, 'restored'); await run(['restore', 'latest', '--target', restored]);
  await verifyBackup(path.join(restored, snapshots[0].paths.find(file => path.basename(file) === 'snapshot').slice(1)));
  const { inventory, json, encode } = await import('../scripts/linux/files.mjs');
  const rebuild = path.join(restored, snapshots[0].paths.find(file => path.basename(file) === 'rebuild').slice(1));
  const manifest = await json(path.join(rebuild, 'rebuild-manifest.json'));
  await assertPayloadClosure(rebuild);
  assert.equal(encode((await inventory(rebuild)).filter(row => row.path !== 'rebuild-manifest.json')), encode(manifest.files));
  await run([...retentionArgs]); await run(['check', '--read-data']);
  assert.equal(JSON.parse(await run(['snapshots', '--json'])).length, 1);
  const { exists } = await import('../scripts/linux/files.mjs');
  assert.equal(await exists(env.RESTIC_CACHE_DIR), false);
});

test('Linux restic restores a file larger than the pack ceiling through both guarded and manual recovery paths', { skip: process.platform !== 'linux' }, async t => {
  await verifyRestic();
  const root = await temporary(t), source = path.join(root, 'large-save.json.gz'), size = resticPackLimit + 1024 ** 2;
  const file = await open(source, 'wx');
  try { await file.truncate(size); await file.write(Buffer.from('synthetic-save-end'), 0, 18, size - 18); } finally { await file.close(); }
  const password = path.join(root, 'password'); await writeFile(password, 'synthetic-restore-only', { mode: 0o600 });
  const env = { PATH: '/usr/bin:/bin', HOME: root, RESTIC_REPOSITORY: path.join(root, 'repository'), RESTIC_PASSWORD_FILE: password };
  const run = args => guardedRestic({ root: path.join(root, 'temp'), reserve: 0, binary: '/usr/local/bin/restic', args, env });
  await run(['init']); await run(['backup', source]);
  for (const manual of [false, true]) {
    const destination = path.join(root, manual ? 'manual' : 'guarded');
    if (manual) {
      const result = await execute(process.execPath, [fileURLToPath(new URL('../scripts/linux/restore-offhost.mjs', import.meta.url)),
        'latest', destination, path.join(root, 'manual-temp'), '0'], { env });
      assert.match(result.stdout, /Snapshot restored/);
    } else await run(['restore', 'latest', '--target', destination]);
    const restored = path.join(destination, source.slice(1));
    assert.equal((await stat(restored)).size, size);
    assert.deepEqual(await readFile(restored), await readFile(source));
  }
});

test('real guarded prune repacks shared packs after forget removes a snapshot and reclaims bytes', { skip: process.platform !== 'linux' }, async t => {
  await verifyRestic();
  const root = await temporary(t), source = path.join(root, 'source'); await mkdir(source);
  const password = path.join(root, 'password'); await writeFile(password, 'synthetic-prune-only', { mode: 0o600 });
  const env = { PATH: '/usr/bin:/bin', HOME: root, RESTIC_REPOSITORY: path.join(root, 'repository'), RESTIC_PASSWORD_FILE: password };
  const run = args => guardedRestic({ root: path.join(root, 'temp'), reserve: 0, binary: '/usr/local/bin/restic', args, env });
  const kept = path.join(source, 'kept'), removed = path.join(source, 'removed');
  await writeFile(kept, randomBytes(2 * 1024 ** 2)); await writeFile(removed, randomBytes(2 * 1024 ** 2));
  await run(['init']); await run(['backup', source, '--tag', 'old']);
  const old = JSON.parse(await run(['snapshots', '--json']))[0].id;
  await rm(removed); await run(['backup', source, '--tag', 'keep']);
  const { inventory } = await import('../scripts/linux/files.mjs');
  const packed = async () => (await inventory(path.join(env.RESTIC_REPOSITORY, 'data'))).reduce((sum, row) => sum + (row.bytes ?? 0), 0);
  const before = await packed();
  await run(['forget', old]);
  assert.equal(JSON.parse(await run(['snapshots', '--json'])).length, 1);
  const result = await run(['prune', '--max-unused', '0', '--repack-small']);
  assert.match(result, /repacking packs/); assert(await packed() < before - 1024 ** 2);
  await run(['check', '--read-data']);
});

test('explicit state cache persists across commands and checks reserve without entering the temporary pack budget', async t => {
  const root = await temporary(t), cacheDir = path.join(root, 'state', 'cache'), temp = path.join(root, 'temp');
  const checks = [];
  for (const command of ['snapshots', 'ls']) {
    await guardedRestic({ root: temp, reserve: 1234, args: [command], env: { RESTIC_CACHE_DIR: 'untrusted' }, cacheDir,
      timeoutMs: 120 * 60000, check: async (...args) => { checks.push(args); },
      execute: async (_binary, args, options) => {
        assert.equal(options.env.RESTIC_CACHE_DIR, cacheDir);
        assert.equal(args[args.indexOf('--cache-dir') + 1], cacheDir);
        assert(!args.includes('--no-cache')); assert(args.includes('--no-lock'));
        assert.equal(options.timeoutMs, 120 * 60000);
        await writeFile(path.join(cacheDir, 'cached-tree'), 'synthetic cached metadata');
        return '';
      } });
    assert.deepEqual(await readdir(temp), []);
    assert.equal(await readFile(path.join(cacheDir, 'cached-tree'), 'utf8'), 'synthetic cached metadata');
  }
  assert(checks.some(([dir, bytes, reserve]) => dir === cacheDir && bytes === 0 && reserve === 1234));
});

test('executor bounds and redacts failure diagnostics, enforces its deadline, and streams large ls listings', async t => {
  const root = await temporary(t), script = path.join(root, 'synthetic-restic.mjs'), messages = [];
  const secret = 'synthetic-private-value', repository = 'b2:synthetic-bucket:chunk-picker', host = 'synthetic-host';
  const raw = `Fatal: ${repository} ${host} ${secret}: connection refused`;
  await writeFile(script, `process.stderr.write(${JSON.stringify(raw)}); process.exitCode = 1;`);
  await assert.rejects(executeRestic(process.execPath, [script], { env: process.env, log: value => messages.push(value) }));
  const log = messages.join('\n'); assert.match(log, /Fatal.*connection refused/i);
  for (const privateValue of [secret, repository, host]) assert(!log.includes(privateValue));
  assert(redactedResticTail((raw + '\n').repeat(10000)).length <= 1536);
  assert(redactedResticTail((raw + '\n').repeat(10000)).split('\n').length <= 8);
  await writeFile(script, 'setInterval(() => {}, 1000);');
  await assert.rejects(executeRestic(process.execPath, [script], { env: process.env, timeoutMs: 50, log: () => {} }));
  await writeFile(script, "process.stdout.write('synthetic-listing'.repeat(400000));");
  assert.equal(await executeRestic(process.execPath, [script, 'ls'], { env: process.env }), '');
  await assert.rejects(executeRestic(process.execPath, [script], { env: process.env, log: () => {} }));
});

test('integrity commands bypass supplied persistent caches and retain read-only repository access', async t => {
  const root = await temporary(t), cacheDir = path.join(root, 'shared-cache');
  for (const command of ['check', 'stats']) {
    await guardedRestic({ root, reserve: 0, args: [command], env: {}, cacheDir, useCache: false,
      execute: async (_binary, args, options) => {
        assert(args.includes('--no-cache')); assert(args.includes('--no-lock'));
        assert(!args.includes('--cache-dir')); assert(!args.includes('--with-cache'));
        assert.notEqual(options.env.RESTIC_CACHE_DIR, cacheDir);
        return '';
      } });
  }
});

test('new capture cannot report success when stale indexes reference a missing data pack', { skip: !realResticAvailable }, async t => {
  const f = await realOffhostFixture(t);
  await rm(await f.packOfType('data'));
  const manifestFile = path.join(f.backup, 'manifest.json');
  const { encode, json } = await import('../scripts/linux/files.mjs');
  await writeFile(manifestFile, encode({ ...await json(manifestFile), snapshotAt: new Date().toISOString(), createdAt: new Date().toISOString() }));
  const previous = await json(path.join(f.settings.controlDir, 'offhost-status.json'));
  await assert.rejects(offhostBackup({ ...f, config: {}, ping: async () => assert.fail('must not ping success') }));
  // backup itself succeeded using stale indexes; verification must catch it.
  const snapshots = JSON.parse(await f.run(['snapshots', '--json'])); assert.equal(snapshots.length, 2);
  const status = await json(path.join(f.settings.controlDir, 'offhost-status.json'));
  assert.equal(status.result, 'failed'); assert.equal(status.lastSuccessAt, previous.lastSuccessAt);
  assert.deepEqual(await readdir(f.settings.scratchRoot), []);
  // Reverification of the failed tagged snapshot must fail without uploading again.
  await assert.rejects(offhostBackup({ ...f, config: {}, ping: async () => false }));
  assert.equal(JSON.parse(await f.run(['snapshots', '--json'])).length, 2);
});

test('daily check and snapshot verification detect remote tree corruption despite a warm shared cache', { skip: !realResticAvailable }, async t => {
  const f = await realOffhostFixture(t), snapshots = JSON.parse(await f.run(['snapshots', '--json']));
  await f.run(['ls', snapshots[0].id, '--recursive']); // Warm the shared metadata cache.
  const { file, offset } = await f.rootTreeBlob(snapshots[0].id), bytes = await readFile(file);
  // Restic stores packs read-only on Linux; make this one writable to corrupt it.
  bytes[offset] ^= 1; await chmod(file, 0o600); await writeFile(file, bytes);
  await assert.rejects(offhostBackup({ ...f, config: {}, ping: async () => false }));
  await assert.rejects(offhostCheck({ ...f, config: {} }));
  const { json } = await import('../scripts/linux/files.mjs');
  assert.equal((await json(path.join(f.settings.controlDir, 'offhost-check-status.json'))).result, 'failed');
  assert.equal((await json(path.join(f.settings.controlDir, 'offhost-status.json'))).result, 'failed');
  assert.deepEqual(await readdir(f.settings.scratchRoot), []);
});
