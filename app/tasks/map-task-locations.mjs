import { chunkPlanningTaskKeys, baseLocationId } from './chunk-planning-index.mjs';

const isCustom = task => task?.id?.startsWith('custom:') || task?.id?.startsWith('rs3:task:custom:');
const surfaceIdCache = new WeakMap();
function getSurfaceIds(world) {
  const chunks = world?.chunks;
  if (!chunks || typeof chunks !== 'object') return new Set();
  if (chunks instanceof Map) {
    let cached = surfaceIdCache.get(chunks);
    if (!cached || cached.size !== chunks.size) {
      const set = new Set();
      for (const key of chunks.keys()) set.add(String(key));
      cached = { size: chunks.size, set };
      surfaceIdCache.set(chunks, cached);
    }
    return cached.set;
  }
  return new Set(Object.keys(chunks));
}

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
  for (let i = 0; i < references.length; i++) {
    const reference = references[i];
    wanted.add(typeof reference === 'string' ? reference : reference?.id);
  }
  const byId = new Map(), customTasks = [];
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i], id = task.id;
    if (wanted.has(id)) byId.set(id, task);
    if (isCustom(task)) customTasks.push(task);
  }
  const candidates = new Map();
  for (let i = 0; i < references.length; i++) {
    const reference = references[i];
    const task = byId.get(typeof reference === 'string' ? reference : reference?.id);
    if (task) candidates.set(task.id, task);
  }
  for (let i = 0; i < customTasks.length; i++) candidates.set(customTasks[i].id, customTasks[i]);

  const eligible = [];
  for (const task of candidates.values()) {
    if (task.status === 'available' && task.obligation !== false && !task.hidden && !task.record?.NeverShow && !task.neverShow) eligible.push(task);
  }
  if (!eligible.length) return {};

  // The planning index's location keys per task, without its evidence rows.
  const keysByTask = chunkPlanningTaskKeys(definitions, eligible, world);
  const surfaceIds = getSurfaceIds(world);
  const projected = {};
  for (let i = 0; i < eligible.length; i++) {
    const taskId = eligible[i].id;
    const keys = keysByTask.get(taskId);
    if (!keys) { projected[taskId] = []; continue; }
    const surface = new Set();
    for (const key of keys) {
      const surfaceId = baseLocationId(key);
      if (surfaceIds.has(surfaceId)) surface.add(surfaceId);
    }
    projected[taskId] = [...surface].sort();
  }
  return projected;
}
