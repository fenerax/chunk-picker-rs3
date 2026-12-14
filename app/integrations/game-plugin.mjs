import { randomUUID } from 'node:crypto';
import { observedSkills } from '../core/game-progress.mjs';
import { canonicalTitle as canonicalQuest, normalizeQuestTitle, UNMAPPED_QUEST_REASONS } from './quest-mapping.mjs';
import { validateRuneMetricsTimestamp, validateObservedSkill } from '../core/game-progress.mjs';
import { lookupPermanentId } from '../tasks/identity.mjs';

const fail = message => { throw Object.assign(new TypeError(message), { status: 400 }); };
export function fields(value, allowed, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object.`);
  if (Object.keys(value).some(key => !allowed.includes(key))) fail(`Unknown ${label} field.`);
}
const skillNames = new Map(observedSkills.map(name => [name.toUpperCase(), name]));
skillNames.set('RUNECRAFT', 'Runecrafting');
skillNames.set('HITPOINTS', 'Constitution');

export function validatePluginReport(body) {
  fields(body, ['v', 'seq', 'sentAt', 'world', 'position', 'skills', 'quests', 'diagnostics', 'achievements', 'items', 'bank'], 'report');
  if (body.items !== undefined) validatePluginItems(body);
  if (body.bank !== undefined) validatePluginBank(body);
  if (body.achievements !== undefined) {
    const value = body.achievements;
    fields(value, ['snapshot', 'part', 'parts', 'complete'], 'achievements');
    if (['skills', 'quests', 'diagnostics'].some(key => body[key] !== undefined)) fail('Send achievement parts separately from skills, quests and diagnostics.');
    if (typeof value.snapshot !== 'string' || !/^[a-f0-9]{16}$/.test(value.snapshot)
      || !Number.isInteger(value.parts) || value.parts < 1 || value.parts > 8
      || !Number.isInteger(value.part) || value.part < 1 || value.part > value.parts
      || !Array.isArray(value.complete)) fail('Achievements needs a snapshot, part, parts from 1 to 8 and a complete array.');
    let previous = -1;
    for (const row of value.complete) {
      if (!Array.isArray(row) || row.length !== 4 || !Number.isSafeInteger(row[0]) || row[0] < 0 || row[0] <= previous
        || typeof row[1] !== 'string' || row[1].length < 1 || row[1].length > 120 || /[\x00-\x1f\x7f-\x9f]/.test(row[1])
        || !Number.isSafeInteger(row[2]) || row[2] < -1 || !Number.isSafeInteger(row[3]) || row[3] < -1) fail('Achievement rows need sorted unique IDs, a name of 1 to 120 characters without controls, and integer categories at least -1.');
      previous = row[0];
    }
  }
  // Diagnostics are the plugin's own status lines, shown only to this player and admins.
  if (body.diagnostics !== undefined && (!Array.isArray(body.diagnostics) || body.diagnostics.length > 80
    || body.diagnostics.some(line => typeof line !== 'string' || line.length > 160 || /[\x00-\x1f\x7f]/.test(line)))) fail('Diagnostics must be at most 80 single lines of up to 160 characters.');
  if (body.v !== 1 || !Number.isSafeInteger(body.seq) || body.seq < 0) fail('Use v:1 and a nonnegative integer seq.');
  validateRuneMetricsTimestamp(body.sentAt);
  fields(body.position, ['x', 'z', 'floor'], 'position');
  for (const key of ['x', 'z', 'floor']) if (!Number.isInteger(body.position[key]) || body.position[key] < 0 || body.position[key] > (key === 'floor' ? 3 : 199)) fail('Position needs map-square x/z from 0 to 199 and floor from 0 to 3.');
  if (body.world !== undefined) {
    fields(body.world, ['id', 'beta'], 'world');
    if (!Number.isInteger(body.world.id) || body.world.id < 1 || body.world.id > 10000 || typeof body.world.beta !== 'boolean') fail('World needs an integer id from 1 to 10000 and a beta boolean.');
  }
  const skills = [];
  if (body.skills !== undefined) {
    fields(body.skills, Object.keys(body.skills ?? {}), 'skills');
    if (Object.keys(body.skills).length > observedSkills.length) fail('Too many skills.');
    const seen = new Set();
    for (const [name, value] of Object.entries(body.skills)) {
      const skill = skillNames.get(name.toUpperCase());
      if (!skill) fail(`Unknown game skill: ${name}.`);
      fields(value, ['level', 'xp'], 'skill'); validateObservedSkill(skill, value);
      if (value.xp > 200000000 || seen.has(skill)) fail('Skill XP must be at most 200000000; do not repeat a skill.');
      seen.add(skill); skills.push({ skill, level: value.level, xp: value.xp });
    }
  }
  if (body.quests !== undefined) {
    fields(body.quests, ['finished', 'started'], 'quests');
    const seen = new Set();
    for (const kind of ['finished', 'started']) {
      if (!Array.isArray(body.quests[kind]) || body.quests[kind].length > 500) fail('Quests needs finished and started arrays, at most 500 each.');
      for (const title of body.quests[kind]) {
        if (typeof title !== 'string' || !title.trim() || title !== title.trim() || title.length > 160 || /[\x00-\x1f\x7f]/.test(title)) fail('Quest names must be short, nonempty text.');
        const key = canonicalQuest(title);
        if (!key || seen.has(key)) fail('Do not repeat quest names.');
        seen.add(key);
      }
    }
  }
  return { ...body, skills: body.skills === undefined ? undefined : skills };
}

const itemName = name => typeof name === 'string' && name.length >= 1 && name.length <= 80 && !/[\x00-\x1f\x7f-\x9f]/.test(name);
const itemId = id => Number.isSafeInteger(id) && id >= 0 && id <= 1000000;
// A container the plugin could not read is null, never an empty list.
function validateItemRows(rows, label) {
  if (rows === null) return;
  if (!Array.isArray(rows) || rows.length > 64) fail(`Items ${label} must be null or at most 64 rows.`);
  const slots = new Set();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 4 || !Number.isInteger(row[0]) || row[0] < 0 || row[0] > 63 || slots.has(row[0])
      || !itemId(row[1]) || !Number.isSafeInteger(row[2]) || row[2] < 1 || row[2] > 2147483647 || !itemName(row[3])) {
      fail(`Item rows need a unique slot from 0 to 63, an item ID, a positive count and a name of 1 to 80 characters without controls.`);
    }
    slots.add(row[0]);
  }
}
function validatePluginItems(body) {
  const value = body.items;
  fields(value, ['snapshot', 'worn', 'backpack', 'journal', 'toolbelt', 'pouch'], 'items');
  if (['skills', 'quests', 'diagnostics', 'achievements', 'bank'].some(key => body[key] !== undefined)) fail('Send items separately from skills, quests, diagnostics, achievements and the bank.');
  if (typeof value.snapshot !== 'string' || !/^[a-f0-9]{16}$/.test(value.snapshot)) fail('Items needs a 16-character snapshot.');
  validateItemRows(value.worn, 'worn'); validateItemRows(value.backpack, 'backpack');
  // Optional, from plugins that saw toolbelt and pouch in accepts. Null means unreadable.
  if (value.pouch !== undefined) validateItemRows(value.pouch, 'pouch');
  if (value.toolbelt !== undefined && value.toolbelt !== null) {
    if (!Array.isArray(value.toolbelt) || value.toolbelt.length > 128) fail('The tool belt must be null or at most 128 rows.');
    let previous = '';
    for (const row of value.toolbelt) {
      if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || !/^[A-Z0-9_]{1,40}$/.test(row[0]) || row[0] <= previous
        || !Number.isInteger(row[1]) || row[1] < 1 || row[1] > 1000) fail('Tool belt rows need sorted unique names of A-Z, 0-9 and _ and a value from 1 to 1000.');
      previous = row[0];
    }
  }
  fields(value.journal, ['id', 'events'], 'item journal');
  if (typeof value.journal.id !== 'string' || !/^[a-f0-9]{16}$/.test(value.journal.id) || !Array.isArray(value.journal.events) || value.journal.events.length > 32) {
    fail('The item journal needs a 16-character id and at most 32 events.');
  }
  let previous = 0;
  for (const event of value.journal.events) {
    if (!Array.isArray(event) || ![3, 4].includes(event.length) || event.length === 4 && !['live', 'beta', 'unknown'].includes(event[3]) || !Number.isSafeInteger(event[0]) || event[0] <= previous || !itemId(event[1]) || !itemName(event[2])) {
      fail('Item journal events need increasing positive IDs, an item ID, a name and optionally a live, beta or unknown observation environment.');
    }
    previous = event[0];
  }
}

// The bank travels alone, in up to 8 parts of [id, count] in slot order. age is how many
// seconds ago the plugin last saw the bank change, since a closed bank's contents go stale.
function validatePluginBank(body) {
  const value = body.bank;
  fields(value, ['snapshot', 'part', 'parts', 'age', 'rows'], 'bank');
  if (['skills', 'quests', 'diagnostics', 'achievements', 'items'].some(key => body[key] !== undefined)) fail('Send bank parts separately from skills, quests, diagnostics, achievements and items.');
  if (typeof value.snapshot !== 'string' || !/^[a-f0-9]{16}$/.test(value.snapshot)
    || !Number.isInteger(value.parts) || value.parts < 1 || value.parts > 8 || !Number.isInteger(value.part) || value.part < 1 || value.part > value.parts
    || !Number.isInteger(value.age) || value.age < 0 || value.age > 604800 || !Array.isArray(value.rows) || value.rows.length > 700) {
    fail('The bank needs a snapshot, part, parts from 1 to 8, an age from 0 to 604800 seconds and at most 700 rows.');
  }
  for (const row of value.rows) {
    if (!Array.isArray(row) || row.length !== 2 || !itemId(row[0]) || !Number.isSafeInteger(row[1]) || row[1] < 1 || row[1] > 2147483647) fail('Bank rows need an item ID and a positive count.');
  }
}

// Saved display labels flatten wiki links. Only retained raw labels with the
// explicit family/group syntax identify an achievement; never guess a suffix.
export function matchPluginAchievements(state, memberId, rows, diaryDefinitions) {
  const member = state.members.find(row => row.id === memberId);
  if (!member) throw new RangeError('Unknown player.');
  const mapping = new Map(), completed = new Set(member.completedTasks), matched = new Set();
  for (const task of state.tasks) {
    if (task.category !== 'Diary') continue;
    const raw = task.rawLabel ?? state.identityRegistry?.entries?.[task.id]?.rawLabel ?? lookupPermanentId(task.id)?.rawLabel ?? task.label;
    const match = typeof raw === 'string' && /^~\|([^|#]+)#([^|#]+)\|~ (.+)$/.exec(raw);
    if (!match) continue;
    // A reviewed rename retains the exact group prefix and the saved task
    // ID. Never derive aliases from a player's free-form display label.
    const prefix = raw.slice(0, -match[3].length);
    const display = diaryDefinitions?.[raw]?.DisplayLabel;
    const keys = new Set([normalizeQuestTitle(match[3])]);
    if (typeof display === 'string' && display.startsWith(prefix)) keys.add(normalizeQuestTitle(display.slice(prefix.length)));
    for (const key of keys) {
      if (!key) continue;
      const candidates = mapping.get(key) ?? [];
      candidates.push({ taskId: task.id, label: task.label }); mapping.set(key, candidates);
    }
  }
  const candidates = [], unclear = [], seen = new Set(); let unmatchedCount = 0;
  for (const [achievementId, title] of rows) {
    if (seen.has(achievementId)) continue;
    seen.add(achievementId);
    const tasks = mapping.get(normalizeQuestTitle(title)) ?? [];
    for (const task of tasks) matched.add(task.taskId);
    if (!tasks.length) { unmatchedCount++; continue; }
    if (tasks.every(task => completed.has(task.taskId))) continue;
    const row = { achievementId, title, candidates: tasks };
    if (tasks.length === 1) candidates.push(row); else unclear.push({ ...row, reason: 'unclear' });
  }
  return { candidates, unclear, completeCount: seen.size, matchedTaskCount: matched.size, unmatchedCount };
}

export const ACHIEVEMENT_REVIEW_LIMIT = 200;

export function pluginProposal(state, memberId, report, questMapping) {
  const member = state.members.find(member => member.id === memberId);
  if (!member) throw new RangeError('Unknown player.');
  const skills = [], quests = [], observedQuests = [], unmatched = { skills: [], quests: [] };
  for (const observation of report.skills ?? []) {
    const before = member.skillProgress?.[observation.skill];
    if (!before || before.level !== observation.level || before.xp !== observation.xp) skills.push({ skill: observation.skill,
      before: before ? { level: before.level, xp: before.xp } : null, after: { level: observation.level, xp: observation.xp } });
  }
  for (const kind of ['finished', 'started']) for (const title of report.quests?.[kind] ?? []) {
    const key = canonicalQuest(title), candidates = questMapping.get(key) ?? [];
    const match = candidates.length === 1 && state.tasks.some(task => task.id === candidates[0].taskId && task.category === 'Quest') ? candidates[0] : null;
    if (!match) { unmatched.quests.push({ title, reason: candidates.length > 1 ? 'Several quest completions match. Review manually.'
      : UNMAPPED_QUEST_REASONS[key] ?? (/\(miniquest\)$/i.test(title) ? 'Miniquest. The picker has no completion task for it.' : 'No whole-quest completion matches this name.') }); continue; }
    if (kind !== 'finished') continue;
    observedQuests.push({ taskId: match.taskId, title: match.title });
    if (!member.completedTasks.includes(match.taskId)) quests.push({ ...match });
  }
  const achievements = (report.achievementReview ?? []).filter(row => row.candidates.some(task => !member.completedTasks.includes(task.taskId)));
  return { preview: { previewId: randomUUID(), stateRevision: state.revision, memberId, fetchedAt: report.sentAt,
    world: report.world ?? null, skills, quests, unmatched, startedQuests: report.quests?.started ?? [],
    achievements: achievements.slice(0, ACHIEVEMENT_REVIEW_LIMIT), achievementsMore: report.achievementsMore ?? 0,
    items: (report.itemReview ?? []).filter(row => !member.completedTasks.includes(row.taskId)), itemsMore: report.itemsMore ?? 0,
    unmappedItems: report.unmappedItems ?? [], unmappedItemsMore: report.unmappedItemsMore ?? 0,
    itemRetentionIssue: report.itemRetentionIssue ?? null },
  command: { type: 'apply-game-progress', memberId, fetchedAt: report.sentAt, skills: report.skills ?? [], quests: observedQuests, achievements: [] } };
}
