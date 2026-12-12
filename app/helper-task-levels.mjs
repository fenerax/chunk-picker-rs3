const LEVEL_FIELDS = ['Skills', 'Requirements', 'SkillsNeeded', 'SkillReqs'];

/** Retain numeric skill gates in compact task results without the full records.
 * These are task requirements, never observed personal levels or completion.
 */
export function helperTaskLevels(task) {
  const requirements = {};
  const record = task?.record;
  if (!record) return requirements;
  for (let i = 0; i < LEVEL_FIELDS.length; i++) {
    const bucket = record[LEVEL_FIELDS[i]];
    if (!bucket || typeof bucket !== 'object') continue;
    for (const skill in bucket) {
      if (!Object.hasOwn(bucket, skill)) continue;
      const level = Number(bucket[skill]);
      if (Number.isSafeInteger(level) && level >= 1 && level <= 120) {
        const prev = requirements[skill];
        if (prev === undefined || level > prev) requirements[skill] = level;
      }
    }
  }
  return requirements;
}
