import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformModuleForBundle, buildBrowserModuleBundle } from '../app/module-bundle.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
