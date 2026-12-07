import { chunkPlanningTaskKeys, baseLocationId } from './chunk-planning-index.mjs';

const isCustom = task => task?.id?.startsWith('custom:') || task?.id?.startsWith('rs3:task:custom:');

/** Project default active tasks onto surface chunk IDs for map badges.
 * Planning indexes only the already-presented rows and available custom tasks,
 * so non-visible catalogue rows do not add indexing work or badge counts.
 */
export function projectMapTaskLocations(definitions, result, world) {
  const tasks = Array.isArray(result?.tasks) ? result.tasks : [];
  // Index only presented IDs; the last catalogue row for an ID wins, as in a
  // complete ID map, without one map entry per catalogue row.
  const references = result?.presentation?.tasks ?? [];
  const wanted = new Set();
  for (const reference of references) wanted.add(typeof reference === 'string' ? reference : reference?.id);
  const byId = new Map();
  for (const task of tasks) { const id = task.id; if (wanted.has(id)) byId.set(id, task); }
  const candidates = new Map();
  for (const reference of references) {
    const task = byId.get(typeof reference === 'string' ? reference : reference?.id);
    if (task) candidates.set(task.id, task);
  }
  for (const task of tasks) if (isCustom(task)) candidates.set(task.id, task);

  const eligible = [...candidates.values()].filter(task => task.status === 'available'
    && task.obligation !== false && !task.hidden && !task.record?.NeverShow && !task.neverShow);
  if (!eligible.length) return {};

  // The planning index's location keys per task, without its evidence rows.
  const keysByTask = chunkPlanningTaskKeys(definitions, eligible, world);
  const surfaceIds = world?.chunks instanceof Map ? new Set([...world.chunks.keys()].map(String))
    : new Set(Object.keys(world?.chunks ?? {}));
  const projected = new Map(eligible.map(task => [task.id, new Set()]));
  for (const [taskId, keys] of keysByTask) {
    const surface = projected.get(taskId);
    if (surface) for (const key of keys) { const surfaceId = baseLocationId(key); if (surfaceIds.has(surfaceId)) surface.add(surfaceId); }
  }
  return Object.fromEntries([...projected].map(([taskId, locations]) => [taskId, [...locations].sort()]));
}
