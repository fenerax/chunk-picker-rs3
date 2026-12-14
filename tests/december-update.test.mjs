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

test('retired goals keep their IDs without supplying equipment or gating the beginner diary', () => {
  for (const [skill, label] of [['Attack', 'Wield the ~|Vanquish (melee)|~'], ['Magic', 'Wield ~|vanquish (magic)|~'],
    ['Ranged', 'Wield a ~|vanquish (ranged)|~'], ['Diary', '~|Lumbridge Achievements#Beginner|~ Herald the Dawn']]) {
    assert.equal(current.challenges[skill][label].NeverShow, true);
    assert.equal(permanentTaskId(skill, label, previous.challenges[skill][label]),
      permanentTaskId(skill, label, current.challenges[skill][label]));
  }
  const complete = '~|Lumbridge Achievements#Beginner|~ Complete the Beginner Achievements';
  const requirements = Object.keys(current.challenges.Diary[complete].Tasks);
  assert.deepEqual(requirements, Object.keys(previous.challenges.Diary[complete].Tasks).filter(k => !k.endsWith('Herald the Dawn')));
  assert.ok(!Object.keys(current.equipment).some(k => /^(Vanquish \()| of Trials$/.test(k)));
  const gloves = Object.entries(current.challenges.Extra).filter(([name]) => name.includes('brawling gloves'));
  assert.equal(gloves.length, 10);
  for (const [name, row] of gloves) {
    assert.ok(row.NeverShow && row.ManualChecks.length && !row.Items);
    assert.equal(permanentTaskId('Extra', name, row), permanentTaskId('Extra', name, previous.challenges.Extra[name]));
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
});
