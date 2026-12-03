#!/usr/bin/env node
// Builds rust/cold-solver for wasm32-unknown-unknown and installs the result as
// app/tasks/cold-solver/cold-solver.wasm. The build is reproducible: a pinned
// rustc, no external crates, local paths remapped and symbols stripped, so the
// committed module can be checked byte for byte.
//
//   node scripts/build-cold-solver-wasm.mjs           build and install
//   node scripts/build-cold-solver-wasm.mjs --check   build and compare with the committed module
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const RUSTC_VERSION = '1.99.0';
const root = fileURLToPath(new URL('..', import.meta.url));
const crate = path.join(root, 'rust', 'cold-solver');
const installed = path.join(root, 'app', 'tasks', 'cold-solver', 'cold-solver.wasm');
const target = 'wasm32-unknown-unknown';
const targetDir = path.join(crate, 'target');
const check = process.argv.includes('--check');

const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { cwd: crate, encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.stderr.write(result.stdout ?? ''); process.stderr.write(result.stderr ?? '');
    throw new Error(`${command} ${args.join(' ')} exited with ${result.status}`);
  }
  return result.stdout;
};
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

const version = run('rustc', ['--version']).trim();
if (!version.startsWith(`rustc ${RUSTC_VERSION} `)) {
  const message = `cold solver: expected rustc ${RUSTC_VERSION}, found "${version}"`;
  if (check) throw new Error(`${message}; byte identity needs the pinned compiler.`);
  console.warn(`${message}; the module will not match the committed build.`);
}
const cargoHome = process.env.CARGO_HOME ?? path.join(homedir(), '.cargo');
// Cargo passes crate sources by relative path; panic locations embed them, so
// Windows separators are mapped to the Linux spelling CI builds with.
const sources = ['lib.rs', 'transport.rs'].map(file => `--remap-path-prefix=src\\${file}=src/${file}`);
const rustflags = [`--remap-path-prefix=${crate}=/cold-solver`, `--remap-path-prefix=${cargoHome}=/cargo`, ...(process.platform === 'win32' ? sources : []), '-Cstrip=symbols'];
run('cargo', ['build', '--locked', '--release', '--lib', '--target', target, '--target-dir', targetDir], {
  stdio: ['ignore', 'inherit', 'inherit'],
  env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: rustflags.join('\x1f'), RUSTFLAGS: '', CARGO_INCREMENTAL: '0' },
});
const built = readFileSync(path.join(targetDir, target, 'release', 'cold_solver.wasm'));
// The module must not embed local paths.
for (const needle of [crate, root, homedir()]) {
  for (const form of new Set([needle, needle.replaceAll('\\', '/')])) {
    if (built.includes(Buffer.from(form))) throw new Error(`cold solver: the module embeds a local path (${form.length} chars)`);
  }
}
new WebAssembly.Module(built);
if (check) {
  const committed = existsSync(installed) ? readFileSync(installed) : Buffer.alloc(0);
  if (!committed.equals(built)) {
    console.error(`cold solver: committed module ${sha256(committed)} (${committed.length} B) differs from the build ${sha256(built)} (${built.length} B).`);
    console.error('Run node scripts/build-cold-solver-wasm.mjs and commit app/tasks/cold-solver/cold-solver.wasm.');
    process.exit(1);
  }
  console.log(`cold solver: committed module matches the build (${built.length} B, sha256 ${sha256(built)}).`);
} else {
  writeFileSync(installed, built);
  console.log(`cold solver: wrote ${path.relative(root, installed)} (${built.length} B, sha256 ${sha256(built)}).`);
}
