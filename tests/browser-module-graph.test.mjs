import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Select the independent public dataset before importing application modules.
process.env.RS3_DATASET = 'open-f2p';
const { createServer } = await import('../app/server.mjs');

test('real browser entry and optional full-state tools serve every module dependency', { timeout: 120000 }, async t => {
  const previousGuestMode = process.env.RS3_GUEST_MODE;
  process.env.RS3_GUEST_MODE = '1';
  t.after(() => {
    if (previousGuestMode === undefined) delete process.env.RS3_GUEST_MODE;
    else process.env.RS3_GUEST_MODE = previousGuestMode;
  });
  const directory = await mkdtemp(path.join(tmpdir(), 'browser-module-graph-'));
  let app;
  t.after(async () => {
    try { await app?.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  app = await createServer({ dataDir: path.join(directory, 'game'), packsDir: path.join(directory, 'packs'),
    packSelection: path.join(directory, 'packs', 'selection.json'), port: 0, host: '127.0.0.1',
    predictionPrewarm: false, idleMemoryOptions: { delayMs: 60000 }, shutdownDeadlineMs: 2000 });
  await app.listen();
  const origin = `http://127.0.0.1:${app.address().port}`;
  const joined = await fetch(`${origin}/join/${app.store.getAccessToken()}`, { redirect: 'manual' });
  assert.equal(joined.status, 303);
  const cookie = joined.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  let guest = false;
  const queue = ['/'], seen = new Set();
  const get = route => fetch(new URL(route, origin), { headers: guest ? {} : { Cookie: cookie }, redirect: 'manual',
    signal: AbortSignal.timeout(30000) });
  function enqueue(specifier, from) {
    const url = new URL(specifier, new URL(from, origin));
    assert.equal(url.origin, origin, `Same-origin browser dependency from ${from}`);
    const route = url.pathname + url.search;
    if (!seen.has(route) && !queue.includes(route)) queue.push(route);
  }
  async function walk() {
    while (queue.length) {
      assert.ok(seen.size < 600, 'Bounded browser graph');
      const route = queue.shift();
      if (seen.has(route)) continue;
      seen.add(route);
      const response = await get(route);
      assert.equal(response.status, 200, route);
      const source = await response.text();
      if (route === '/' || route === '/guest/') {
        for (const match of source.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/g)) enqueue(match[1], route);
        for (const match of source.matchAll(/<link\b[^>]*\brel=["']modulepreload["'][^>]*\bhref=["']([^"']+)["']/g)) enqueue(match[1], route);
      } else if (/\.mjs(?:\?|$)/.test(route)) {
        assert.match(response.headers.get('content-type'), /javascript/, route);
        const routePrefix = /^(\/v\/[a-f0-9]{16})\//.exec(route)?.[1] ?? '';
        for (const match of source.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g)) {
          // These dynamic imports execute only in dataset-runtime's Node branches,
          // including the opt-in CI dataset receipt writer.
          if (route.endsWith('/dataset-runtime.mjs') && (['./datasets.mjs', './dataset-inputs.mjs', '/guest/datasets.mjs', '/guest/dataset-inputs.mjs', 'node:worker_threads', 'node:fs'].includes(match[1])
            || /^\/v\/[a-f0-9]{16}\/(?:datasets|dataset-inputs)\.mjs$/.test(match[1]))) continue;
          assert.ok(match[1].startsWith('.') || guest && match[1].startsWith('/guest/') || !guest && /^\/v\/[a-f0-9]{16}\//.test(match[1]), `Browser-safe import in ${route}: ${match[1]}`);
          enqueue(match[1], route);
        }
        for (const match of source.matchAll(/datasetJSON\(["'](app\/data\/[^"']+\.json)["']\)/g)) enqueue((guest ? '/guest' : routePrefix) + match[1].slice(3), route);
      } else {
        assert.match(response.headers.get('content-type'), /application\/json/, route);
        assert.doesNotThrow(() => JSON.parse(source), route);
      }
    }
  }
  await walk();
  const versionedApp = [...seen].find(route => /^\/v\/[a-f0-9]{16}\/app\.mjs$/.test(route));
  assert.ok(versionedApp, 'Use the versioned bundled script entry declared by the real shell');
  const versionPrefix = versionedApp.slice(0, -'/app.mjs'.length);
  assert.equal((await get(versionedApp)).headers.get('cache-control'), 'private, max-age=31536000, immutable');
  assert.equal((await fetch(new URL(versionedApp, origin), { redirect: 'manual' })).status, 401, 'Authenticated versioned bundle entry');
  const versionedMain = `${versionPrefix}/main.mjs`;
  assert.equal((await get(versionedMain)).headers.get('cache-control'), 'private, max-age=31536000, immutable');
  assert.equal((await fetch(new URL(versionedMain, origin), { redirect: 'manual' })).status, 401, 'Authenticated versioned entry');
  const coreResp = await get(`${versionPrefix}/data/dataset-runtime-core.json`);
  const idResp = await get(`${versionPrefix}/data/dataset-runtime-identity.json`);
  const fullResp = await get('/data/dataset-runtime.json');
  assert.equal(coreResp.status, 200);
  assert.equal(idResp.status, 200);
  assert.equal(coreResp.headers.get('cache-control'), 'private, max-age=31536000, immutable');
  assert.equal(idResp.headers.get('cache-control'), 'private, max-age=31536000, immutable');
  assert.equal((await fetch(new URL(`${versionPrefix}/data/dataset-runtime-core.json`, origin), { redirect: 'manual' })).status, 401);
  assert.equal((await fetch(new URL(`${versionPrefix}/data/dataset-runtime-identity.json`, origin), { redirect: 'manual' })).status, 401);
  assert.equal((await get('/data/dataset-runtime-core.json')).status, 404);
  assert.equal((await get('/data/dataset-runtime-identity.json')).status, 404);
  const metaResp = await get('/data/dataset-runtime-meta.json');
  assert.equal(metaResp.status, 200);
  assert.match(metaResp.headers.get('cache-control') ?? '', /no-cache|must-revalidate/);
  assert.equal((await fetch(new URL('/data/dataset-runtime-meta.json', origin), { redirect: 'manual' })).status, 401);
  const staleResp = await get('/v/0000000000000000/app.mjs');
  assert.equal(staleResp.status, 404);
  assert.equal((await staleResp.json()).code, 'ASSET_VERSION_CHANGED');
  const [coreData, idData, fullData] = await Promise.all([coreResp.json(), idResp.json(), fullResp.json()]);
  assert.deepEqual(Object.keys({ ...coreData.values, ...idData.values }).sort(), Object.keys(fullData.values).sort());
  assert.ok(!Object.hasOwn(coreData.values, 'app/data/identity-registry.mjs#authoredTasks'));
  assert.ok(Object.hasOwn(idData.values, 'app/data/identity-registry.mjs#authoredTasks'));
  // Execute the served registry with browser dataset selection. Suppress only
  // automatic screen mounting, as the guest entry does before configuration.
  const page = { location: { pathname: '/guest/' }, setTimeout, clearTimeout };
  const source = (await (await get(versionedApp)).text()).replaceAll('import.meta.url', JSON.stringify(origin + versionedApp));
  const reads = [];
  const browserFetch = path => { reads.push(path); return get(path); };
  page.fetch = browserFetch;
  await new Function('globalThis', 'process', 'fetch', `return (async () => {\n${source}\n})();`)(page, undefined, browserFetch);
  const resolve = page[Symbol.for(`rs3.bundle:${versionPrefix}`)];
  const runtime = await resolve('/dataset-runtime.mjs');
  const { helperSections } = await resolve('/helper.mjs');
  const bootstraps = () => reads.filter(path => /dataset-runtime(?:-core)?\.json/.test(path));
  assert.deepEqual(bootstraps(), [`${versionPrefix}/data/dataset-runtime-core.json`]);
  assert.ok(helperSections.some(section => section.id === 'training'));
  for (const section of helperSections) {
    const tool = await section.load();
    assert.equal(typeof tool[section.render], 'function');
    assert.equal(tool, await resolve(`/helper-${section.id}.mjs`));
  }
  assert.equal((await resolve('/dataset-runtime.mjs')).selectedDataset, runtime.selectedDataset);
  assert.deepEqual(bootstraps(), [`${versionPrefix}/data/dataset-runtime-core.json`]);
  // Individual versioned modules stay available for lazy dynamic imports and reference checks.
  queue.push(versionedMain);
  await walk();
  assert.ok(seen.has(`${versionPrefix}/data/slayer-unlock-gates.mjs`), 'Versioned graph rewrites ../data/ imports cleanly');
  // Optional reference tools retain their own unversioned graph even when main
  // uses versioned routes. The main-only public candidate check cannot exercise this seam.
  queue.push('/main.mjs', '/core/state.mjs', '/core/planning.mjs');
  await walk();
  for (const route of ['/core/rules.mjs', '/core/transport-access.mjs', '/core/teleport-returns.mjs', '/core/teleport-return-cache.mjs', '/core/plugin-item-evidence.mjs']) {
    assert.ok(seen.has(route), `Traversed ${route}`);
    assert.equal((await fetch(new URL(route, origin), { redirect: 'manual' })).status, 401, `Authenticated ${route}`);
  }
  for (const route of ['/tasks/engine.mjs', '/tasks/worker.mjs']) assert.equal((await get(route)).status, 404, route);
  guest = true; seen.clear(); queue.push('/guest/');
  await walk();
  assert.ok(seen.has('/guest/main.mjs'), 'Guest mode uses the real picker screen');
  assert.ok(seen.has('/guest/guest-transport.mjs'));
  assert.ok(seen.has('/guest/map.mjs'));
  for (const route of ['/guest/tasks/engine.mjs', '/guest/tasks/worker.mjs', '/guest/api/state']) assert.equal((await get(route)).status, 404, route);
});
