import { createHash } from 'node:crypto';
import { applyDefinitionOverlays } from './definition-overlays.mjs';

// Reviewed changes from the 2 December game update (#425), checked against
// the 3 December cache. Only the legacy dataset uses these exact selectors.
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const patch = (path, before, after) => ({ path, beforePresent: before !== undefined,
  ...(before === undefined ? {} : { before, beforeRecordSha256: hash(before) }),
  afterPresent: after !== undefined, ...(after === undefined ? {} : { after }) });
const patches = [];
const change = (...args) => patches.push(patch(...args));
const chunk = (id, ...path) => {
  const [base, section] = id.split('-');
  return ['chunks', base, ...(section ? ['Sections', section] : []), ...path];
};
const move = (from, to, name, replacement = name) => {
  change(chunk(from, 'NPC', name), 1);
  change(chunk(to, 'NPC', replacement), undefined, 1);
};

// The October object catalogue independently supplies the same bank chest.
export const removedBankPlacement = 'object-173619958e034d34a7c8adc6@28:0:3205:3369';
for (const name of ['Bank chest', 'Quest Portal', 'Storage Chest']) change(chunk('12852', 'Object', name), 1);
change(chunk('12852', 'Shop', "May's Quest Caravan"), true);
move('12852', '12598', 'May');
change(chunk('12598', 'NPC', 'Zaida'), undefined, 1);
move('12850-1', '12341-1', 'Nastroth');
move('11575-1', '12850-1', 'Chaplain Sarah', 'Sister Sarah');
move('11573', '12853-1', 'Mess Sergeant Ramsey', 'Cook Ramsey');
move('9030', '12850-1', 'Tobias Bronzearms');
change(chunk('Burthorpe Mine', 'NPC', 'Tobias Bronzearms'), 1);
// NPC 14881 retains Trade. NPC 14870 only has Talk to and no retained stock.
// Keep Ramsey's authored shop key (including his former title) for saved goals.
const ramsey = "Mess Sergeant Ramsey's Cooking Supplies Shop";
change(chunk('11573', 'Shop', ramsey), true);
change(chunk('12853-1', 'Shop', ramsey), undefined, true);
const tobias = "Tobias Bronzearms's Mining Supplies Shop";
for (const area of ['9030', 'Burthorpe Mine']) change(chunk(area, 'Shop', tobias), true);
for (const [id, city] of [['12594', 'Lumbridge'], ['12084-1', 'Falador'], ['12853-1', 'Varrock']])
  change(chunk(id, 'NPC', 'Herald of ' + city), 1);

// Preserve permanent identities and existing completion records. Only the
// specific removed cape objective disappears from the beginner checklist.
function retire(category, label, reason) {
  change(['challenges', category, label, 'NeverShow'], undefined, true);
  change(['challenges', category, label, 'ManualChecks'], undefined, [reason]);
}
const beginner = '~|Lumbridge Achievements#Beginner|~ ';
retire('Diary', beginner + 'Herald the Dawn', 'Retired on 2 December 2026. The herald cape is no longer obtainable.');
change(['challenges', 'Diary', beginner + 'Complete the Beginner Achievements', 'Tasks', beginner + 'Herald the Dawn'], 'Diary');
for (const [skill, label] of [['Attack', 'Wield the ~|Vanquish (melee)|~'], ['Magic', 'Wield ~|vanquish (magic)|~'],
  ['Ranged', 'Wield a ~|vanquish (ranged)|~']]) retire(skill, label, 'Vanquish became cosmetic on 2 December 2026.');

change(['slayerMasterTasks', 'Jacquelyn', 'Ghosts'], { CombatLevel: 20, Weight: 10 });
for (const skill of ['Agility', 'Cooking', 'Fishing', 'Firemaking', 'Hunter', 'Magic', 'Melee', 'Mining',
  'Prayer', 'Ranged', 'Smithing', 'Thieving', 'Woodcutting']) {
  const item = 'Brawling gloves (' + skill + ')';
  change(['codeItems', 'dropTables', 'WildernessDropTable+', item], '1/650@1');
  change(['codeItems', 'dropTables', 'RevenantRareDrops+', item], ['Hunter', 'Smithing'].includes(skill) ? '2/15@1' : '1/15@1');
}
for (const skill of ['Agility', 'Cooking', 'Fishing', 'FM', 'Hunter', 'Mining', 'Prayer', 'Smithing', 'Thieving', 'WC']) {
  const label = 'Obtain ~|brawling gloves (' + skill + ')|~';
  retire('Extra', label, 'Retired on 2 December 2026. Brawling gloves no longer drop.');
  change(['challenges', 'Extra', label, 'Items'], ['Brawling gloves (' + skill + ')']);
}

// Crafting guide structs 53770–53772, 53779 and the individual shield,
// studded and mystic rows. Mystic weapons and New Varrock use separate rows.
for (const [level, rows] of [
  [1, [['leather vambraces', 11], ['a leather shield', 19]]],
  [10, [['a hard leather cowl', 25], ['hard leather gloves', 25], ['hard leather boots', 27],
    ['a hard leather body', 28], ['hard leather chaps', 28], ['a hard leather shield', 29]]],
  [20, [['a studded leather coif', 38], ['a studded body', 41], ['studded leather gloves', 42],
    ['studded leather boots', 43], ['studded chaps', 44], ['a studded leather shield', 45]]],
  [30, [['snakeskin boots', 45], ['snakeskin vambraces', 47], ['a snakeskin bandana', 48],
    ['snakeskin chaps', 51], ['a snakeskin body', 53]]],
  [40, [['carapace gloves', 30], ['carapace boots', 31], ['a carapace helm', 33],
    ['carapace legs', 34], ['a carapace torso', 35], ['a carapace shield', 36]]],
  [50, [['mystic boots', 51], ['a mystic hat', 53], ['a mystic robe bottom', 54],
    ['a mystic robe top', 55], ['a mystic shield', 58]]],
]) for (const [item, before] of rows) {
  const label = item.startsWith('a ') ? 'Craft a ~|' + item.slice(2) + '|~' : 'Craft ~|' + item + '|~';
  change(['challenges', 'Crafting', label, 'Level'], before, level);
}

// Inventory 3 is distinguished by its bird snare and box trap. Inventories
// 4/13/17/24/31/38 all added rope and incense, only some added a saw.
for (const town of ['Lumbridge', 'Falador', 'Varrock', 'Edgeville', 'Rimmington', 'Al Kharid', 'Zanaris']) {
  const store = town + ' General Store';
  change(['shopItems', store, 'Security book'], true);
  for (const item of ['Incense burner', 'Rope']) change(['shopItems', store, item], undefined, true);
}
change(['shopItems', 'Lumbridge General Store', 'Saw'], undefined, true);
for (const store of ['Moon Clan General Store', "Trader Stan's Trading Post"])
  change(['shopItems', store, 'Security book'], true);

// Cache inventories 7 and 25. Preserve the separate stock from inventory 556.
const lowe = "Lowe's Archery Emporium";
for (const part of ['vambraces', 'boots', 'bandana', 'body', 'chaps'])
  change(['shopItems', lowe, 'Snakeskin ' + part], undefined, true);
for (const [part, before, after] of [['boots', 22.7, 31.4], ['gloves', 22.7, 31.4], ['helm', 90.8, 125.6],
  ['legs', 99.8, 138.1], ['shield', 90.8, 125.6], ['torso', 104.4, 144.4]]) {
  const name = 'Carapace ' + part;
  change(['shopItems', lowe, name], true);
  change(['shopItems', "Betty's Magic Emporium", name], undefined, true);
  change(['equipment', name, 'class'], 'ranged', 'magic');
  change(['equipment', name, 'armour'], before, after);
  // Item param 750 and Defence guide 15383 still require 30 Defence.
  change(['equipment', name, 'tier'], 30, 40);
}

// Only the six armour pieces flipped membership. The wand and orb remain
// free, with Magic 60 to equip and Runecrafting 40 to make (struct 53925).
for (const [part, before, after] of [['boots', 31.4, 56.6], ['gauntlets', 31.4, 56.6], ['helm', 125.6, 226.4],
  ['shield', 125.6, 226.4], ['legs', 138.1, 249], ['body', 144.4, 260.3]]) {
  const name = 'Splitbark ' + part;
  change(['equipment', name, 'members'], false, true);
  change(['equipment', name, 'requirements', 'Defence'], 40, 60);
  change(['equipment', name, 'tier'], 40, 60);
  change(['equipment', name, 'armour'], before, after);
}
for (const [skill, label] of [['Crafting', 'Craft a piece of ~|splitbark armour|~'],
  ['Defence', 'Wear a piece of ~|splitbark armour|~']]) {
  change(['challenges', skill, label, 'Level'], 40, 60);
  change(['challenges', skill, label, 'Not F2P'], undefined, true);
}
change(['challenges', 'Nonskill', 'Blow a kiss between the tables in Shilo Village bank (Splitbark helm, Mud pie, Rune platebody)',
  'Skills', 'Defence'], 50, 60);
for (const [part, label, damage] of [['wand', 'Wield a ~|splitbark wand|~', 384], ['orb', 'Wield a ~|splitbark orb|~', 192]]) {
  const name = 'Splitbark ' + part;
  change(['challenges', 'Magic', label, 'Level'], 40, 60);
  change(['equipment', name, 'requirements', 'Magic'], 40, 60);
  change(['equipment', name, 'tier'], 40, 60);
  change(['equipment', name, 'accuracy'], 628, 1132);
  change(['equipment', name, 'ability_damage'], damage, damage * 1.5);
}

export const decemberUpdate = { schemaVersion: 1, id: 'december-update', version: '2026-12-02.v1', patches };

// Avoid copying entire archived equipment records or the bank list into
// source. Fingerprints refer to the prepared legacy records before deletion.
const cosmetics = {
  'Boots of Trials': 'e52eb65402aaeb8d0d509557578469cff80d21323184adf19368c8226863972e',
  'Bracers of Trials': '2add6cb4bf27577fe0fd57b0815fc473058a60d9e3f3b5642a4e7d1d631bb345',
  'Helm of Trials': 'ba775cf80eb478525287659eebd1d9ae14bee47c961e7d10dd0348fed083a958',
  'Platebody of Trials': 'ecfed4f57f7ccc2a50847d8f2b3ebdfa66d86b10542b138622c9e0dfbedc1c37',
  'Platelegs of Trials': '45c2ec45090043278a5ad78fe9be2e78e290aed2b32692cbb7dbf995e1bc5929',
  'Vanquish (magic)': '759a215aaaaad95e2dc6ba0c6a7736c7da27e44b5a988a5183daa4c4673ebd3e',
  'Vanquish (melee)': '4d8eb7b095b86809543f11c81c2a267fa0d0731d83db9e1d2d62101a17133d1f',
  'Vanquish (ranged)': '6c2a97bd62a3268d859ae9df9717a418369286791a6e9d2716c3b81ba85fd2f7',
};

export function removeDecemberRetirements(data) {
  const edits = [];
  for (const [name, expected] of Object.entries(cosmetics)) {
    const row = data.equipment[name];
    if (row === undefined) continue;
    if (hash(row) !== expected) throw new TypeError('December equipment drift: ' + name);
    edits.push(patch(['equipment', name], row));
  }
  const banks = data.unnotingChunks;
  if (banks.includes('12852')) {
    if (hash(banks) !== 'd2dbd270399a1da8d5d3ba42f730118b94c500e583bc079211316669c6fa7dcc')
      throw new TypeError('December bank list drift');
    edits.push(patch(['unnotingChunks'], banks, banks.filter(id => id !== '12852')));
  }
  return applyDefinitionOverlays(data, [{ ...decemberUpdate, patches: edits }]);
}
