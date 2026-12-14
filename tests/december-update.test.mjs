import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDatasetInputs } from '../app/dataset-bootstrap.mjs';
import { selectedDataset } from '../app/dataset-runtime.mjs';
import { createDefinitionPipeline } from '../app/dataset-pipeline.mjs';
import { selectedDefinitionOverlays } from '../app/data/selected-definition-overlays.mjs';
import { decemberUpdate } from '../app/data/december-update.2026-12-02.v1.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { itemMembershipBlocker } from '../app/tasks/membership.mjs';
import { permanentTaskId } from '../app/tasks/identity.mjs';
import { canonicalTitle, createQuestMapping } from '../app/integrations/quest-mapping.mjs';
import { matchPluginAchievements } from '../app/integrations/game-plugin.mjs';
import { createTaskEngine } from '../app/tasks/engine.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { lookupNpcMetadata } from '../app/data/cache-npcs.mjs';
import { skillGuideCatalogue, archivedSkillGuideCatalogue } from '../app/data/skill-guides.mjs';

const raw = await loadDatasetInputs(selectedDataset, { loadTaskMap: false });
const input = JSON.parse(raw.definitionBytes.toString('utf8'));
const previous = createDefinitionPipeline({ overlays: selectedDefinitionOverlays.filter(o => o !== decemberUpdate) })
  .prepareServerDefinitions(input, selectedDataset);
const current = createDefinitionPipeline().prepareServerDefinitions(input, selectedDataset);

test('the December changes are guarded, immutable and survive serialization and worker replay', () => {
  assert.equal(previous.chunks[12852].Object['Bank chest'], 1);
  assert.ok(previous.unnotingChunks.includes('12852'));
  assert.ok(previous.equipment['Vanquish (magic)']);
  const transported = structuredClone(current);
  const prepared = createDefinitionPipeline().prepareWorkerDefinitions(transported, selectedDataset);
  assert.deepEqual(prepared.chunks[12852], current.chunks[12852]);
  assert.deepEqual(prepared.equipment['Splitbark body'], current.equipment['Splitbark body']);
  assert.equal(prepared.equipment['Vanquish (magic)'], undefined);
  const drift = { ...previous, chunks: { ...previous.chunks, 12852: { ...previous.chunks[12852],
    Object: { ...previous.chunks[12852].Object, 'Bank chest': 2 } } } };
  assert.throws(() => createDefinitionPipeline().prepareServerDefinitions(drift, selectedDataset), /drift.*Bank chest/);
});

test('Gower Farm has no bank or caravan through either retained or cache resources', () => {
  for (const cacheResources of [false, true]) {
    const world = buildWorld(current, { dataset: selectedDataset, cacheResources });
    const farm = world.resourceContents.get('12852');
    for (const name of ['Bank chest', 'Quest Portal', 'Storage Chest']) assert.equal(farm.Object[name], undefined);
    assert.ok(farm.Object['Quest Noticeboard']);
    assert.equal(farm.Shop["May's Quest Caravan"], undefined);
    assert.equal(farm.NPC.May, undefined);
    if (cacheResources) assert.equal(world.cacheResources.byChunk.get('12852').has('facility:bank-chest'), false);
  }
  assert.ok(!current.unnotingChunks.includes('12852'));
  assert.ok(current.unnotingChunks.includes('12598'));
  assert.equal(current.chunks[12598].NPC.May, 1);
  assert.equal(current.chunks[12598].NPC.Zaida, 1);
});

test('moved NPCs and their services follow the reviewed sections', () => {
  const c = current.chunks;
  assert.equal(c[12850].Sections[1].NPC.Nastroth, undefined);
  assert.equal(c[12341].Sections[1].NPC.Nastroth, 1);
  assert.equal(c[12850].Sections[1].NPC['Sister Sarah'], 1);
  assert.equal(c[12850].Sections[1].NPC['Tobias Bronzearms'], 1);
  assert.equal(c[12853].Sections[1].NPC['Cook Ramsey'], 1);
  const store = "Mess Sergeant Ramsey's Cooking Supplies Shop";
  assert.equal(c[12853].Sections[1].Shop[store], true);
  assert.equal(c[11573].Shop[store], undefined);
  assert.equal(current.slayerMasterTasks.Jacquelyn.Ghosts, undefined);
  assert.deepEqual(current.slayerMasterTasks.Vannaka, previous.slayerMasterTasks.Vannaka);
  for (const table of ['WildernessDropTable+', 'RevenantRareDrops+']) {
    const names = Object.keys(current.codeItems.dropTables[table]);
    assert.ok(names.length && !names.some(n => n.startsWith('Brawling gloves')));
  }
});

test('retired goals keep their IDs without supplying equipment or loot', () => {
  for (const [skill, label] of [['Attack', 'Wield the ~|Vanquish (melee)|~'], ['Magic', 'Wield ~|vanquish (magic)|~'],
    ['Ranged', 'Wield a ~|vanquish (ranged)|~']]) {
    assert.equal(current.challenges[skill][label].NeverShow, true);
    assert.equal(permanentTaskId(skill, label, previous.challenges[skill][label]),
      permanentTaskId(skill, label, current.challenges[skill][label]));
  }
  for (const [label, row] of Object.entries(current.challenges.Nonskill)) if (label.includes('from your lorehound')) {
    assert.ok(row.NeverShow && !row.Output);
  }
  assert.ok(!Object.keys(current.equipment).some(k => /^(Vanquish \()| of Trials$/.test(k)));
  const gloves = Object.entries(current.challenges.Extra).filter(([name]) => name.includes('brawling gloves'));
  assert.equal(gloves.length, 10);
  for (const [name, row] of gloves) {
    assert.ok(row.NeverShow && row.ManualChecks.length && !row.Items);
    assert.equal(permanentTaskId('Extra', name, row), permanentTaskId('Extra', name, previous.challenges.Extra[name]));
  }
});

test('the replacement diary and clue objectives preserve their completion records and geography', () => {
  const prefix = '~|Lumbridge Achievements#Beginner|~ ';
  const diary = current.challenges.Diary, old = prefix + 'Herald the Dawn';
  assert.equal(diary[old].DisplayLabel, prefix + 'A Brief Beef');
  assert.ok(!diary[old].NeverShow);
  assert.equal(diary[prefix + 'Complete the Beginner Achievements'].Tasks[old], 'Diary');
  assert.deepEqual(current.codeItems.chunksPlus[diary[old].Chunks[0]], ['12850-2', '12851-1']);
  assert.equal(diary[prefix + 'The Rules of Engagement'].DisplayLabel, prefix + 'Hear Ye, Hear Ye!');
  const id = permanentTaskId('Diary', old, previous.challenges.Diary[old]);
  const player = { id: 'one', completedTasks: [] };
  const state = { members: [player], tasks: [{ id, category: 'Diary', rawLabel: old, label: 'Herald the Dawn' }] };
  const report = [[789, 'A Brief Beef']];
  assert.equal(matchPluginAchievements(state, player.id, report, diary).candidates[0].candidates[0].taskId, id);
  player.completedTasks.push(id);
  assert.equal(matchPluginAchievements(state, player.id, report, diary).candidates.length, 0);
  const clue = 'Speak to the Challenge Mistress in Burthorpe.';
  assert.match(current.challenges.Nonskill[clue].DisplayLabel, /Slayer Master/);
  for (const [category, name] of [['Diary', old], ['Nonskill', clue]]) {
    assert.equal(permanentTaskId(category, name, current.challenges[category][name]),
      permanentTaskId(category, name, previous.challenges[category][name]));
  }
  for (const cacheResources of [false, true]) {
    const world = buildWorld(current, { dataset: selectedDataset, cacheResources });
    const north = world.resourceContents.get('11574');
    assert.equal(north.Object['Potato patch'], undefined);
    assert.equal(north.Object['Spinning wheel'], undefined);
    assert.equal(world.resourceContents.get('12851').Sections[2].Object['Spinning wheel'], 1);
  }
});

test('quest starts and rewards use December requirements and the tutorial has a single completion', () => {
  const { Quest, Archaeology } = current.challenges;
  assert.equal(Quest['~|Demon Slayer|~ 1'].Skills.Attack, 12);
  assert.equal(Quest['~|Vampyre Slayer|~ 1'].QuestPointsNeeded, 10);
  assert.equal(Object.values(Quest['~|Demon Slayer|~ Complete the quest'].XpReward)[0], 500);
  const old = 'Complete the ~|Archaeology tutorial|~', name = '~|Archaeology 101|~ Complete the quest';
  assert.equal(Archaeology[old], undefined);
  assert.equal(Quest[name].QuestPoints, 1);
  assert.equal(permanentTaskId('Quest', name, Quest[name]), permanentTaskId('Archaeology', old, previous.challenges.Archaeology[old]));
  assert.deepEqual(Quest[name].Chunks, previous.challenges.Archaeology[old].Chunks);
  const tasks = Object.values(current.challenges).flatMap(group => Object.values(group));
  assert.equal(tasks.filter(t => t.Tasks?.[name] === 'Quest').length, 537); // 535 existing gates plus both cape lists.
  assert.ok(!tasks.some(t => t.Tasks?.[old]));
  assert.deepEqual(current.taskUnlocks.Items['Cerificate of qualification (intern)^'], [{ [name]: 'Quest' }]);
  const points = Object.values(Quest).reduce((sum, row) => sum + Number(row.QuestPoints ?? 0), 0);
  assert.equal(points, 476);
  for (const tier of ['Master Quest Cape', 'Completionist Cape']) {
    const cape = current.challenges.Diary['~|Completionist achievements#' + tier + '|~ Quest Cape'];
    assert.equal(cape.QuestPointsNeeded, points);
    assert.equal(cape.Tasks[name], 'Quest');
  }
});

test('crafting levels are independent of wield requirements, variants and stock', () => {
  const c = current.challenges.Crafting;
  for (const [name, level] of [['~|leather vambraces|~', 1], ['a ~|hard leather body|~', 10],
    ['a ~|studded leather shield|~', 20], ['~|snakeskin boots|~', 30], ['a ~|carapace torso|~', 40],
    ['a ~|mystic shield|~', 50], ['a ~|mystic wand|~', 57], ['a ~|studded leather shield|~ in New Varrock', 45]])
    assert.equal(c['Craft ' + name].Level, level, name);
  const torso = current.equipment['Carapace torso'];
  assert.equal(torso.requirements.Defence, 30);
  assert.equal(torso.class, 'magic');
  const shops = current.shopItems;
  assert.equal(shops["Lowe's Archery Emporium"]['Carapace torso'], undefined);
  assert.equal(shops["Lowe's Archery Emporium"]['Snakeskin body'], true);
  assert.equal(shops["Betty's Magic Emporium"]['Carapace torso'], true);
  assert.equal(shops['Lumbridge General Store'].Saw, true);
  for (const town of ['Falador', 'Varrock', 'Al Kharid']) assert.equal(shops[town + ' General Store'].Saw, true);
  for (const town of ['Zanaris', 'Edgeville', 'Rimmington']) assert.ok(!shops[town + ' General Store'].Saw);
  assert.equal(shops['Lumbridge General Store']['Security book'], undefined);
  assert.ok(shops['Falador General Store'].Rope);
});

test('F2P retains Splitbark weapons but loses all six armour pieces', () => {
  for (const name of current.codeItems.itemsPlus['SplitbarkArmour[+]']) {
    assert.equal(itemMembershipBlocker(name, true, current)?.code, 'members-only-item', name);
    assert.equal(current.equipment[name].requirements.Defence, 60);
  }
  for (const name of ['Splitbark orb', 'Splitbark wand']) {
    assert.equal(itemMembershipBlocker(name, true, current), null);
    assert.equal(current.equipment[name].requirements.Magic, 60);
  }
  assert.equal(current.challenges.Crafting['Craft a piece of ~|splitbark armour|~']['Not F2P'], true);
  for (const [skill, other] of [['Crafting', 'Runecrafting'], ['Runecrafting', 'Crafting']]) {
    const row = current.challenges[skill]['Craft a ~|splitbark|~ weapon or shield'];
    assert.equal(row.Level, 60);
    assert.equal(row.Skills[other], 60);
    assert.equal(current.skillItems[skill][row.Output]['Splitbark shield'], undefined);
  }
  const shield = current.challenges.Crafting['Craft a ~|splitbark shield|~'];
  assert.ok(shield['Not F2P'] && !shield.Skills);
  assert.equal(shield.Output, 'Splitbark shield');
});

test('whole quest imports reuse the tutorial ID and cannot infer off-map completions', () => {
  const catalogue = createTaskEngine(current, { dataset: selectedDataset }).catalogue;
  const mapping = createQuestMapping(current);
  assert.deepEqual(mapping.get('archaeology 101').map(r => r.taskId), ['rs3:task:0000e0']);
  assert.equal(catalogue.filter(r => r.id === 'rs3:task:0000e0').length, 1);
  assert.ok(catalogue.some(r => r.label === 'Lumbridge Achievements A Brief Beef'));
  assert.ok(catalogue.some(r => r.label === 'Easy simple clue step: Speak to the Slayer Master in Burthorpe.'));
  for (const name of ['Learning the Ropes', "All Souls' Eve"]) {
    const row = current.challenges.Quest['~|' + name + '|~ Complete the quest'];
    assert.ok(row.NeverShow && row.ManualChecks.length && !row.Chunks);
    assert.equal(row.QuestPoints, 0);
    assert.equal(mapping.get(canonicalTitle(name))[0].taskId, row.PickerId);
  }
  const crimson = current.challenges.Quest['~|Heralds of Crimson|~ Complete the quest'];
  assert.ok(crimson.ManualChecks.length && crimson['Not F2P']);
  const lamp = current.challenges.Diary['~|Completionist achievements#Master Quest Cape|~ Lamp of Luxury'];
  assert.ok(!lamp.Chunks && lamp.Tasks && !lamp.Output);
  assert.ok(current.codeItems.objectsPlus[lamp.Objects[0]].includes('Bank booth'));
  assert.equal(current.chunks[12338].Sections[1].Object['Quest item reclaim (Diango)'], 1);
});

test('a saved tutorial completion contributes exactly one point to the Vampyre Slayer gate', () => {
  const old = 'Complete the ~|Archaeology tutorial|~', name = '~|Archaeology 101|~ Complete the quest';
  const start = '~|Vampyre Slayer|~ 1';
  const saved = createGroupState([{ id: 'a', name: 'Fixture', unlocked: ['12339'] }]);
  const originalId = permanentTaskId('Archaeology', old, previous.challenges.Archaeology[old]);
  function status(points, completed) {
    const definitions = { chunks: { 12339: {}, 13364: {} }, challenges: { Quest: {
      [name]: { ...current.challenges.Quest[name], Chunks: ['13364'] },
      [start]: current.challenges.Quest[start],
      'Fixture quest': { QuestPoints: points, Chunks: ['12339'] },
    } } };
    saved.members[0].completedTasks = completed ? [originalId] : [];
    const result = createTaskEngine(definitions).evaluate(saved, 'a');
    return result.tasks.find(t => t.rawLabel === start).status;
  }
  assert.equal(status(9, false), 'blocked');
  assert.equal(status(8, true), 'blocked');
  assert.equal(status(9, true), 'available');
});

test('weapon tiers, wield levels, defensive bonuses and cosmetics agree with the updated equipment', () => {
  const eq = current.equipment;
  assert.equal(eq['Abyssal whip'].accuracy, 1694);
  assert.equal(eq['Abyssal whip'].requirements.Attack, 70);
  assert.equal(eq['Abyssal whip'].tier, 75);
  assert.equal(eq['Dark bow'].ability_damage, 1080);
  assert.equal(eq.Silverlight.requirements.Attack, 12);
  assert.equal(current.challenges.Attack['Wield the ~|Silverlight|~'].Level, 12);
  assert.equal(eq['Rune defender'].armour, 76.2);
  assert.equal(eq['Milestone cape (90)'].necromancy_damage, 3.7);
  assert.equal(eq['Custom-fit trimmed spiked masterwork melee helm'].requirements.Defence, 99);
  assert.deepEqual(eq['Snakeskin chaps'].requirements, { Defence: 30 });
  assert.equal(current.challenges.Defence['Wear a piece of ~|pathfinder armour|~'].NeverShow, true);
  for (const item of ['Pathfinder hood', 'Ring of potency', 'Ornate katana']) {
    assert.ok(previous.equipment[item]);
    assert.equal(eq[item], undefined);
  }
});

test('NPC combat levels and Slayer requirements remain independent and variant-specific', () => {
  assert.equal(lookupNpcMetadata('Grifolaroo').consensusCombatLevel, 82);
  assert.equal(current.slayerMonsters.Grifolaroo, 62);
  assert.equal(current.challenges.Slayer['Slay a ~|grifolaroo|~'].Level, 62);
  assert.equal(lookupNpcMetadata('Ganodermic beast').consensusCombatLevel, 95);
  const skeleton = lookupNpcMetadata('Skeleton');
  assert.equal(skeleton.candidates.find(r => r.id === 6091).combatLevel, 42);
  assert.equal(skeleton.candidates.find(r => r.id === 16721).combatLevel, 9);
  assert.equal(skeleton.consensusCombatLevel, null);
  assert.equal(current.chunks[12853].Sections[1].NPC['Jonny the beard'], 1);
  assert.equal(current.chunks[12853].Sections[1].Monster['Jonny the beard'], undefined);
  assert.equal(current.challenges.Dungeoneering['Enter the ~|Edimmu resource dungeon|~'].Level, 92);
});

test('active guides distinguish action retirement from guide removal and preserve the archived evidence', () => {
  const guide = skillGuideCatalogue, actions = guide.combat.actions;
  assert.ok(archivedSkillGuideCatalogue.combat.actions.some(a => a.id === 14690));
  assert.ok(!actions.some(a => a.id === 14690));
  assert.ok(actions.some(a => a.name === 'Weapon Special Attack'));
  assert.equal(actions.find(a => a.name === 'Bloodlust').level, 18);
  assert.equal(guide.combat.summary.actions, actions.length);
  assert.equal(guide.entries.find(e => e.structId === 53758).level, 1);
  assert.equal(guide.entries.find(e => e.structId === 6522).members, true);
  assert.ok(!guide.entries.some(e => [15408, 38958].includes(e.structId)));
  const ids = guide.skills.flatMap(skill => skill.entryIds);
  assert.equal(ids.length, guide.entries.length);
  assert.deepEqual(new Set(ids), new Set(guide.entries.map(e => e.id)));
});
