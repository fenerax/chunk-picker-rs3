import { datasetJSON, selectedDataset } from "../dataset-runtime.mjs";
import { withJewelleryRoutes } from './transport-jewellery.mjs';
const catalogue = await datasetJSON("app/data/transport-routes.2026-10-09.v2.json");

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
// The December update removed both directions of the Taverley boat. Neither
// endpoint belongs to another route. Keep the archived catalogue intact.
export function withoutTaverleyBoat(base) {
  const route = base.routes.find(row => row.id === 'taverley--daemonheim');
  if (!route) return base;
  if (route.kind !== 'boat' || !route.f2p || route.from !== 'ship-taverley-daemonheim' || route.to !== 'ship-daemonheim-coast')
    throw new TypeError('Taverley boat definition drift');
  const routes = base.routes.filter(row => row !== route);
  const unused = new Set([route.from, route.to]);
  for (const row of [...routes, ...base.pendingRoutes]) { unused.delete(row.from); unused.delete(row.to); }
  const stations = base.stations.filter(row => !unused.has(row.id));
  const { summary } = base, { boat } = summary.byKind;
  return { ...base, routes, stations, summary: { ...summary, routes: routes.length, stations: stations.length,
    f2p: summary.f2p - 1, byKind: { ...summary.byKind, boat: { ...boat, total: boat.total - 1, f2p: boat.f2p - 1 } } } };
}
export const TRANSPORT_ROUTES = freeze(selectedDataset.id === 'duo-legacy' ? withoutTaverleyBoat(withJewelleryRoutes(catalogue)) : catalogue);
export const transportStations = new Map(TRANSPORT_ROUTES.stations.map(station => [station.id, station]));
export const transportRouteById = new Map(TRANSPORT_ROUTES.routes.map(route => [route.id, route]));
