// Let offline artwork tools use the same grid and eligibility decisions as
// the picker. Raw collision records include hundreds of isolated regions.
import { SURFACE_GRID, buildWorld } from '../app/data/world.mjs';
import { selectedDataset, datasetJSON } from '../app/dataset-runtime.mjs';
import { loadDatasetInputs } from '../app/dataset-bootstrap.mjs';
import { prepareServerDefinitions } from '../app/dataset-pipeline.mjs';

const { startId, stride, columns, rows } = SURFACE_GRID;
if (stride !== 256) throw new Error('Expected the RS3 surface grid');
const grid = [Math.floor(startId / stride), startId % stride, columns, rows];
if (process.argv.includes('--ship-deck')) {
  const { shipDeck } = await import('../app/web/map-terrain.mjs');
  console.log(JSON.stringify(shipDeck));
} else if (process.argv.includes('--grid')) {
  console.log(JSON.stringify(grid));
} else {
  const raw = await loadDatasetInputs(selectedDataset, { loadTaskMap: false });
  const definitions = prepareServerDefinitions(JSON.parse(raw.definitionBytes.toString('utf8')), selectedDataset);
  const world = buildWorld(definitions, { dataset: selectedDataset, cacheWalking: true, cacheResources: false });
  const cache = await datasetJSON('app/data/cache-walkability.2026-10-07.v1.json');
  const counts = new Map(cache.regions.map(([id, , count]) => [id, count]));
  const regions = [...world.cacheWalking.eligibility].filter(([, row]) => row.eligible)
    .map(([id, row]) => [id, row.reason, counts.get(id) ?? 0]);
  console.log(JSON.stringify({ grid, regions }));
}
