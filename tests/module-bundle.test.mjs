import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { transformModuleForBundle, buildBrowserModuleBundle } from '../app/module-bundle.mjs';
import { availabilityEntryPattern, instrumentAvailabilityEntry } from '../scripts/perf/availability-entry.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const prefix = '/v/0123456789abcdef';

async function executeBundle(t, files) {
  const root = await mkdtemp(path.join(tmpdir(), 'module-bundle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) await writeFile(path.join(root, name), source);
  const bundle = buildBrowserModuleBundle({ root, webRoot: root, prefix });
  const page = {};
  await new Function('globalThis', `return (async () => {\n${bundle.source}\n})();`)(page);
  return page[Symbol.for(`rs3.bundle:${prefix}`)]('/main.mjs');
}

test('array and object rest declarations export exactly the bound names', async t => {
  const entry = await executeBundle(t, { 'main.mjs': `
    const xs = [1, 2, 3], obj = { a: 4, b: 5 };
    export const [head, ...tail] = xs;
    export const { a, ...rest } = obj;
    export const { ['b']: renamed, missing: [fallback] = [6] } = obj;
  ` });
  assert.deepEqual({ ...entry }, { head: 1, tail: [2, 3], a: 4, rest: { b: 5 }, renamed: 5, fallback: 6 });
});

test('default plus namespace imports preserve the default function declaration and ASI boundary', async t => {
  const entry = await executeBundle(t, {
    'm.mjs': 'export const before = f(); export default function f() { return 42; } export const same = f;',
    'main.mjs': `
      import x, * as ns from './m.mjs';
      export const calls = [];
      const foo = () => calls.push(x()), other = () => calls.push(ns.before);
      export const a = 1
      foo(), other()
      export const identical = x === ns.same && x === ns.default;
    `,
  });
  assert.deepEqual({ ...entry }, { a: 1, calls: [42, 42], identical: true });
});

test('failed bundled module initialization can be retried and successful loads share one instance', async t => {
  const entry = await executeBundle(t, {
    'main.mjs': "export { load } from './helper.mjs';",
    'helper.mjs': "export const load = () => import('./tool.mjs');",
    'tool.mjs': "if (!globalThis.attempted) { globalThis.attempted = true; throw new Error('Synthetic failure'); } export const ready = true;",
  });
  await assert.rejects(entry.load(), /Synthetic failure/);
  const [first, second] = await Promise.all([entry.load(), entry.load()]);
  assert.equal(first.ready, true);
  assert.equal(second, first);
  assert.equal(await entry.load(), first);
});

test('malformed declarations and unsupported module constructs fail during transformation', () => {
  for (const source of [
    'export const [head, .tail] = xs;', 'export const [a, ...b, c] = xs;', 'export const { ... } = obj;',
    'export const [head = ] = xs;', 'export { a as };', 'export { a b };', 'export const a = "unfinished',
    'export const a = /unfinished', '/* unfinished', 'export const a = `unfinished', 'export const a = ([)];',
    "import { x } from './m.mjs' with { type: 'json' };", "export { x as 'alias' };",
    'export const resolve = import.meta.resolve;', 'export const load = path => import(path);',
    "export * as 'alias' from './m.mjs';", 'export { x } from path;',
  ]) assert.throws(() => transformModuleForBundle(source, '/main.mjs', { bundledRoutes: new Set() }), SyntaxError, source);
});

test('unsupported circular static imports fail instead of waiting on their own factories', async t => {
  await assert.rejects(executeBundle(t, {
    'main.mjs': "import './dep.mjs';",
    'dep.mjs': "import './main.mjs';",
  }), /circular static import/);
});

test('availability probe captures the existing screen inside standalone and bundled factories', async () => {
  const webRoot = path.join(ROOT, 'app', 'web');
  const standalone = await readFile(path.join(webRoot, 'main.mjs'), 'utf8');
  const bundle = buildBrowserModuleBundle({ root: ROOT, webRoot, prefix });
  for (const path of ['/main.mjs', prefix + '/main.mjs', prefix + '/app.mjs']) assert.match(path, availabilityEntryPattern);
  assert.doesNotMatch(prefix + '/helper.mjs', availabilityEntryPattern);
  for (const source of [standalone, bundle.source]) {
    const instrumented = instrumentAvailabilityEntry(source);
    const factory = instrumented.slice(instrumented.indexOf('const screen = createScreenContext();'), instrumented.indexOf('screen.applyDatasetCopy();'));
    const page = {}, screen = {};
    new Function('globalThis', 'createScreenContext', factory)(page, () => screen);
    assert.equal(page.__availabilityPerfScreen, screen);
  }
  assert.throws(() => instrumentAvailabilityEntry(''), /Expected one picker screen/);
});

test('transformModuleForBundle handles imports, multi-const exports, re-exports, regexes and import.meta.url', () => {
  const src = [
    `// export const ignored = 1;`,
    `/* import { nope } from './nope.mjs'; */`,
    `import { a, b as c } from './dep.mjs';`,
    `export { d, e as f } from '../core/other.mjs';`,
    `export const x = 'import { fake } from "./x.mjs"', y = a / 2;`,
    `const re = /export\\s+const/g;`,
    `const tpl = \`hello \${c} \${re.source}\`;`,
    `export function greet(n) { return tpl + n + import.meta.url; }`,
    `export const loadLazy = () => import('./lazy.mjs');`,
    `export const loadBundled = () => import('./dep.mjs');`,
  ].join('\n');
  const { body, staticDeps } = transformModuleForBundle(src, '/sub/mod.mjs', {
    bundledRoutes: new Set(['/sub/mod.mjs', '/sub/dep.mjs', '/core/other.mjs']),
    prefix: '/v/0123456789abcdef',
  });
  assert.deepEqual(staticDeps, ['/sub/dep.mjs', '/core/other.mjs']);
  assert.ok(body.includes('__def(__exp, "greet", () => greet);'));
  assert.ok(body.includes('__def(__exp, "x", () => x);'));
  assert.ok(body.includes('__def(__exp, "y", () => y);'));
  assert.ok(body.includes('new URL("/v/0123456789abcdef/sub/mod.mjs", import.meta.url).href'));
  assert.ok(body.includes('import("/v/0123456789abcdef/sub/lazy.mjs")'));
  assert.ok(body.includes('__req("/sub/dep.mjs")'));
  assert.ok(body.includes(`const x = 'import { fake } from "./x.mjs"'`));
  assert.ok(!body.includes('__req("/sub/nope.mjs")'));
});

test('buildBrowserModuleBundle produces syntactically valid JS for the full real browser entry graph', () => {
  const { source, routes } = buildBrowserModuleBundle({
    root: ROOT,
    webRoot: path.join(ROOT, 'app', 'web'),
    entryRoute: '/main.mjs',
    prefix: '/v/0123456789abcdef',
  });
  assert.ok(routes.length >= 150, `Expected full browser graph, got ${routes.length}`);
  assert.ok(routes.includes('/main.mjs'));
  assert.ok(routes.includes('/dataset-runtime.mjs'));
  assert.ok(source.includes('"/v/0123456789abcdef/duo-tasks.css"'), 'Dynamically injected startup stylesheets use the versioned prefix');
  assert.ok(!source.includes('node:worker_threads'), 'No Node-only import specifiers in browser bundle');
  assert.ok(!source.includes('node:fs'), 'No Node-only fs import specifiers in browser bundle');
  // Parse inside an async module wrapper with V8 to verify zero syntax errors.
  const withoutImportMeta = source.replaceAll('import.meta.url', '"http://localhost/v/0123456789abcdef/app.mjs"');
  assert.doesNotThrow(() => new Function(`return async () => {\n${withoutImportMeta}\n}`));
});
