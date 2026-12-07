import { entityId, generatedGoalId } from './identity.mjs';
import { equipmentTaskIdentity } from './presentation.mjs';

const cachedTaskIds = new WeakMap();

function equipmentTaskId(name, data) {
  if (!data || typeof data !== 'object') return equipmentTaskIdentity(name, data).id;
  // Match entityId's `data?.PickerEntityId ?? data?.PickerId` short-circuit
  // in a single read per entry so getters and undefined rows keep main's semantics.
  const explicit = data.PickerEntityId ?? data.PickerId;
  const hit = cachedTaskIds.get(data);
  if (hit && hit.name === name && Object.is(hit.explicit, explicit)) return hit.taskId;
  const taskId = generatedGoalId('equipment', entityId('item', name, explicit === undefined ? undefined : { PickerEntityId: explicit }));
  cachedTaskIds.set(data, { name, explicit, taskId });
  return taskId;
}

/** Deduplicated personal obtain evidence, independent of challenge completion. */
export function recordedEquipment(member, definitions = {}) {
  const completed = new Set(member.completedTasks ?? []), manual = new Set(member.obtainedEquipment ?? []);
  return Object.entries(definitions.equipment ?? {}).flatMap(([name, data]) => {
    const taskId = equipmentTaskId(name, data);
    const taskCompleted = completed.has(taskId), addedByHand = manual.has(name);
    if (!taskCompleted && !addedByHand) return [];
    return [{ name, slot: data.slot, taskId, taskCompleted, addedByHand,
      provenance: [...(taskCompleted ? ['task'] : []), ...(addedByHand ? ['manual'] : [])],
      evidence: `${taskCompleted ? 'Explicit personal obtain-task completion' : 'Personal obtain record added by hand'}; current possession and equipped slot are unconfirmed.` }];
  });
}
