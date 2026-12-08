import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {
  SCENARIOS, parseCli, assertSafeOutDir, assertIsolatedWorkspace, cellId, cellCoordinates, syntheticRegion, gridNeighbours,
  growWorld, isConnected, syntheticDefinitions, scaleWorlds, flattenMetrics, scenarioStalls, buildScenarioReceipt,
  buildCombinedReceipt, compareSyntheticReceipts, formatScenarioMarkdown, formatComparisonMarkdown, scrubbedServerEnv,
  liveStageMean,
} from '../scripts/perf/synthetic-scale-bench.mjs';

const grid = Object.freeze({ startId: 7495, columns: 47, rows: 50, stride: 256 });

test('synthetic CLI: scenario subsets, quick profile and refused paths', () => {
  const defaults = parseCli([]);
  assert.deepEqual(defaults.scenarios, SCENARIOS);
  assert.equal(defaults.quick, false);
  assert.equal(defaults.label, 'synthetic');
  assert.match(defaults.outDir.replaceAll('\\', '/'), /\.local\/perf\/synthetic-runs$/);
  const picked = parseCli(['--scenarios', 'soak,scale', '--quick', '--label', 'pr-2', '--compare', 'base.json', '--chrome', 'chrome.exe']);
  assert.deepEqual(picked.scenarios, ['scale', 'soak'], 'Scenarios keep their canonical order.');
  assert.equal(picked.quick, true);
  assert.equal(picked.compare, path.resolve('base.json'));
  assert.equal(parseCli(['--help']).help, true);
  assert.throws(() => parseCli(['--scenarios', 'scale,live']), /Unknown scenario/);
  assert.throws(() => parseCli(['--label', 'bad label']), /Invalid --label/);
  assert.throws(() => parseCli(['--bogus', '1']), /Unknown option/);
  assert.throws(() => parseCli(['--out-dir', path.join('repo', '.local', 'duo', 'runs')]), /save directory/);
  assert.equal(assertSafeOutDir(path.join('repo', '.local', 'perf', 'synthetic-runs')), true);
});

test('synthetic workspace must be a fresh temp directory outside the repository', () => {
  const tmp = path.resolve(os.tmpdir());
  assert.equal(assertIsolatedWorkspace(path.join(tmp, 'rs3-synthetic-scale-abc'), { tmp, root: path.resolve('repo-root') }), path.join(tmp, 'rs3-synthetic-scale-abc'));
  assert.throws(() => assertIsolatedWorkspace(path.join(tmp, 'other-dir'), { tmp }), /Unexpected/);
  assert.throws(() => assertIsolatedWorkspace(path.join(tmp, 'a', 'rs3-synthetic-scale-x'), { tmp }), /directly under/);
  assert.throws(() => assertIsolatedWorkspace(path.resolve('elsewhere', 'rs3-synthetic-scale-x'), { tmp }), /directly under/);
  assert.throws(() => assertIsolatedWorkspace(path.join(tmp, 'rs3-synthetic-scale-x'), { tmp, root: tmp }), /inside the repository/);
});

test('server environment drops inherited secrets and selects absent asset paths', () => {
  const env = scrubbedServerEnv({ PATH: 'p', RS3_DATASET: 'private', RS3_ADMIN_ACCOUNT_IDS: 'x', NODE_OPTIONS: '--inspect', GH_TOKEN: 't', DISCORD_SECRET: 's', MY_API_KEY: 'k' }, path.join('tmp', 'ws'));
  assert.equal(env.PATH, 'p');
  assert.equal(env.RS3_DATASET, 'duo-legacy');
  for (const key of ['RS3_ADMIN_ACCOUNT_IDS', 'NODE_OPTIONS', 'GH_TOKEN', 'DISCORD_SECRET', 'MY_API_KEY']) assert.equal(env[key], undefined, key);
  for (const key of ['RS3_PACKS_DIR', 'RS3_MAP_ASSETS_DIR', 'RS3_GAME_DATA_DIR']) assert.ok(env[key].startsWith(path.join('tmp', 'ws', 'absent')), key);
});

test('grid helpers round-trip surface cells and stay inside the region', () => {
  for (const [x, y] of [[0, 0], [10, 20], [46, 49]]) assert.deepEqual(cellCoordinates(grid, cellId(grid, x, y)), { x, y });
  assert.equal(cellCoordinates(grid, String(grid.startId + grid.stride * 47)), null);
  const region = syntheticRegion(grid, 14);
  assert.equal(region.cells.length, 196);
  assert.ok(region.cells.includes(region.start));
  const allowed = new Set(region.cells);
  assert.equal(gridNeighbours(grid, region.start, allowed).length, 4);
  for (const id of region.cells) for (const next of gridNeighbours(grid, id, allowed)) assert.ok(allowed.has(next));
});

test('growWorld builds connected compact and branching worlds of the requested size', () => {
  const region = syntheticRegion(grid, 14);
  for (const { size, shape } of scaleWorlds(false)) {
    const world = growWorld({ grid, cells: region.cells, start: region.start, size, shape, seed: 17 + size });
    assert.equal(world.length, size, `${shape}-${size}`);
    assert.equal(new Set(world).size, size);
    assert.equal(world[0], region.start);
    assert.ok(isConnected(grid, world), `${shape}-${size} is connected`);
  }
  assert.ok(scaleWorlds(false).some(world => world.size >= 100), 'The full profile covers a 100+ chunk world.');
  assert.deepEqual(scaleWorlds(true).map(world => world.size), [5, 5, 50, 50]);
  const again = growWorld({ grid, cells: region.cells, start: region.start, size: 50, shape: 'branching', seed: 9 });
  assert.deepEqual(again, growWorld({ grid, cells: region.cells, start: region.start, size: 50, shape: 'branching', seed: 9 }), 'Seeded growth is deterministic.');
  // Branching worlds are stringier: fewer unlocked neighbour pairs than the compact blob.
  const pairs = world => { const set = new Set(world); return world.reduce((sum, id) => sum + gridNeighbours(grid, id, set).length, 0) / 2; };
  const compact = growWorld({ grid, cells: region.cells, start: region.start, size: 50, shape: 'compact' });
  assert.ok(pairs(again) < pairs(compact));
  assert.throws(() => growWorld({ grid, cells: region.cells, start: region.start, size: 197 }), /World size/);
  assert.throws(() => growWorld({ grid, cells: region.cells, start: '1', size: 5 }), /outside/);
});

test('synthetic definitions give every cell tasks with letter-only names', () => {
  const region = syntheticRegion(grid, 14);
  const definitions = syntheticDefinitions(grid, region.cells);
  assert.equal(Object.keys(definitions.chunks).length, 196);
  assert.deepEqual(definitions.walkableChunks, region.cells);
  for (const chunk of Object.values(definitions.chunks)) assert.match(chunk.Nickname, /^Synthetic [A-Z]+$/);
  assert.equal(Object.keys(definitions.challenges.Mining).length, 392);
  assert.ok(Object.keys(definitions.challenges.Woodcutting).length > 50);
  for (const skill of ['Fishing', 'Thieving', 'Hunter']) assert.equal(Object.keys(definitions.challenges[skill]).length, 196, skill);
  for (const quest of Object.values(definitions.challenges.Quest)) {
    assert.equal(quest.Chunks.length, 2);
    assert.ok(gridNeighbours(grid, quest.Chunks[0]).includes(quest.Chunks[1]));
  }
});

test('scenario receipts: schemaVersion 2, stalls by step base name, markdown and compare', () => {
  const steps = {
    'scale.compact-5:writes.singleTick': { ms: 9000, worker: {} },
    'scale.compact-5:chunkTasks': { ms: 100, worker: {} },
    'soak.3:soak.cycle': { ms: 200, worker: {} },
    'unbudgeted': { ms: 99999 },
  };
  const stalls = scenarioStalls(steps);
  assert.equal(stalls.stallCount, 1);
  assert.equal(stalls.stalls[0].step, 'scale.compact-5:writes.singleTick');
  assert.equal(stalls.stalls[0].severe, true);
  const scale = buildScenarioReceipt('scale', { metrics: { worlds: { 'compact-5': { cold: { ms: 900 }, singleTick: { optimisticMs: 20, settledMs: 300 } } } }, steps, errors: [] },
    { label: 'base', profile: 'quick', capturedAt: '2026-12-08T00:00:00.000Z' });
  assert.equal(scale.schemaVersion, 2);
  assert.equal(scale.kind, 'synthetic-scale');
  assert.equal(scale.stallCount, 1);
  const markdown = formatScenarioMarkdown(scale);
  assert.match(markdown, /\| world \| cold \|/);
  assert.match(markdown, /\| compact-5 \| 900 \|/);
  assert.match(markdown, /SEVERE/);
  const soak = buildScenarioReceipt('soak', { metrics: { growth: { heapMb: 1.5, nodes: 10 } }, errors: [{ step: 'soak', message: 'x' }] }, { label: 'base' });
  assert.match(formatScenarioMarkdown(soak), /\| growth\.heapMb \| 1\.5 \|/);
  const combined = buildCombinedReceipt([scale, soak], { label: 'base', profile: 'quick' });
  assert.equal(combined.schemaVersion, 2);
  assert.equal(combined.stallCount, 1);
  assert.equal(combined.errorCount, 1);
  assert.deepEqual(Object.keys(combined.scenarios), ['scale', 'soak']);
  assert.deepEqual(flattenMetrics({ a: { b: 1, c: 'x', d: [1] }, e: 2 }), { 'a.b': 1, e: 2 });

  const current = structuredClone(combined);
  current.label = 'head';
  current.scenarios.scale.metrics.worlds['compact-5'].cold.ms = 1350;
  delete current.scenarios.soak;
  const rows = compareSyntheticReceipts(combined, current);
  const cold = rows.find(row => row.metric === 'worlds.compact-5.cold.ms');
  assert.deepEqual(cold, { scenario: 'scale', metric: 'worlds.compact-5.cold.ms', before: 900, after: 1350, delta: 450, pct: 50 });
  assert.equal(rows.find(row => row.metric === 'growth.heapMb').after, null);
  // A single-scenario receipt compares against a combined one.
  assert.equal(compareSyntheticReceipts(scale, current).find(row => row.metric === 'worlds.compact-5.cold.ms').delta, 450);
  assert.match(formatComparisonMarkdown(combined, current), /\| scale \| worlds\.compact-5\.cold\.ms \| 900 \| 1350 \| \+450 \(\+50%\) \|/);
});

test('liveStageMean weights each action by its stage sample count', () => {
  const delta = { actions: {
    predict: { stages: { wakeMs: { count: 2, totalMs: 4000 }, queueMs: { count: 3, totalMs: 300 } } },
    'play-tasks': { stages: { queueMs: { count: 1, totalMs: 100 } } },
    'calculator-wake': {},
  } };
  assert.deepEqual(liveStageMean(delta, 'wakeMs'), { count: 2, meanMs: 2000 });
  assert.deepEqual(liveStageMean(delta, 'queueMs'), { count: 4, meanMs: 100 });
  assert.deepEqual(liveStageMean(delta, 'coalesceMs'), { count: 0, meanMs: null });
  assert.deepEqual(liveStageMean(null, 'wakeMs'), { count: 0, meanMs: null });
});
