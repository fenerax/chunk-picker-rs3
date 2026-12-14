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
export const removedDecemberPlacements = new Set([removedBankPlacement,
  'object-367b0dd8d9d6cbf3ddfb5e85@28:0:2882:3495',
  'object-f7b3b8374bbdde5aaa33c367@28:0:2887:3495']);
change(chunk('11574', 'Object', 'Potato patch'), 1);
change(chunk('11574', 'Object', 'Spinning wheel'), 2);
change(chunk('12851-2', 'Object', 'Spinning wheel'), undefined, 1);
change(chunk('11575-1', 'NPC', 'Challenge Mistress Fara'), 1);
change(chunk('12842', 'NPC', 'Challenge Mistress Rashida'), 1);
for (const id of ['9011-2', '19554', '19809']) change(chunk(id, 'NPC', 'Challenge Mistress Heriau'), id === '19809' ? 2 : 1);
change(chunk('9011-2', 'NPC', 'Heriau'), undefined, 1);
const task = (category, label, field, before, after) => change(['challenges', category, label, field], before, after);
const clue = 'Speak to the Challenge Mistress in Burthorpe.';
task('Nonskill', clue, 'DisplayLabel', undefined, 'Speak to the Slayer Master in Burthorpe.');
task('Nonskill', clue, 'Description', undefined, 'Speak to Turael or Spria west of the Burthorpe lodestone.');
task('Nonskill', 'Mage Training Arena', 'Skills', undefined, { Magic: 7 });
// Item reclaim is a service, not a source of items the player never earned.
change(chunk('12338-1', 'Object', 'Quest item reclaim (Diango)'), undefined, 1);
change(['codeItems', 'objectsPlus', 'QuestItemReclaim[+]'], undefined,
  ['Quest item reclaim (Diango)', 'Bank', 'Bank boat', 'Bank booth', 'Bank chest', 'Banker']);
const mqc = '~|Completionist achievements#Master Quest Cape|~ ';
task('Diary', mqc + 'Lamp of Luxury', 'Chunks', ['12852']);
task('Diary', mqc + 'Lamp of Luxury', 'Objects', undefined, ['QuestItemReclaim[+]']);
task('Diary', mqc + 'Lamp of Luxury', 'Description',
  "Rub these quest lamps that can be reclaimed from May's storage chest, near Varrock lodestone.",
  'Rub the quest lamps. Reclaim earned lamps from Diango in Draynor Village or through the bank interface.');
task('Diary', mqc + "Fred's Shearings", 'Description',
  "Claim 1,940 coins from Fred the Farmer after the 'Sheep Shearer' miniquest.",
  "Collect Fred's full reward when you complete Sheep Shearer.");
task('Diary', '~|Ardougne Achievements#Hard|~ Living on a Prayer', 'Description',
  'Use the Air Guitar emote near the musician outside the monastery south of Ardougne.',
  'Play Air Guitar near the bard outside the monastery south of Ardougne.');
task('Diary', '~|Skills achievements#Combat (Skills)|~ Strength 120', 'Description',
  'Reach virtual level 120 in the Strength skill.', 'Reach level 120 in Strength.');
for (const group of ['Armadylean', 'Bandosian', 'Saradominist', 'Zamorakian', 'Zarosian', 'Guthixian', 'Dragonkin'])
  task('Diary', mqc + group + ' Expert', 'Description', group === 'Dragonkin'
    ? 'Restored at least one of each dragonkin artefact.' : 'Restored a collection of ' + group + ' artefacts.',
  'Restore at least one of each ' + group + ' artefact.');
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

// Retain the raw task keys used by saves, dependencies and overrides.
function retire(category, label, reason) {
  change(['challenges', category, label, 'NeverShow'], undefined, true);
  change(['challenges', category, label, 'ManualChecks'], undefined, [reason]);
}
for (const [item, output] of [['a rope', 'Rope'], ['a bullseye lantern', 'Bullseye lantern (oil)'], ['a spade', 'Spade']]) {
  const label = 'Get ' + item + ' from your lorehound*';
  retire('Nonskill', label, 'The Lorehound no longer gives free items.');
  task('Nonskill', label, 'Output', output);
}
const beginner = '~|Lumbridge Achievements#Beginner|~ ';
const beef = beginner + 'Herald the Dawn', crier = beginner + 'The Rules of Engagement';
// Achievement 789 carries over previous completions. The field crosses the
// region boundary. Either side counts, but the pen at Fred's farm does not.
change(['codeItems', 'chunksPlus', 'LumbridgeCowField[+]'], undefined, ['12850-2', '12851-1']);
task('Diary', beef, 'Chunks', ['12594'], ['LumbridgeCowField[+]']);
task('Diary', beef, 'Monsters', undefined, ['Cow']);
task('Diary', beef, 'Description', 'Claim a herald cape from the herald of Lumbridge.',
  'Kill a cow in the field east of the River Lum, across from Lumbridge.');
task('Diary', crier, 'Description', 'Find out about the Rules of Conduct from the town crier in Draynor.',
  'Ask the Draynor Village town crier what they do around here.');
for (const [prefix, oldName, newName] of [
  [beginner, 'Herald the Dawn', 'A Brief Beef'], [beginner, 'The Rules of Engagement', 'Hear Ye, Hear Ye!'],
  ['~|Skills achievements#Archaeology|~ ', 'Qualification - Intern', 'Archaeology 101'],
  ['~|Completionist achievements#Master Quest Cape|~ ', "Kaiki's Tusks", "Kaigi's Tusks"],
  ['~|Completionist achievements#Trimmed Completionist Cape|~ ', 'Honourary Imcando', 'Honorary Imcando'],
  ['~|Combat Mastery achievements#Hard|~ ', "T'is But a Flesh Wound", "'Tis But a Flesh Wound"],
  ['~|Combat Mastery achievements#Elite|~ ', 'Lets Split Up', "Let's Split Up"],
  ['~|Combat Mastery achievements#Elite|~ ', 'Lets Stay Together', "Let's Stay Together"],
]) task('Diary', prefix + oldName, 'DisplayLabel', undefined, prefix + newName);
task('Diary', '~|Skills achievements#Archaeology|~ Qualification - Intern', 'Description',
  'Complete the Archaeology tutorial.', 'Complete Archaeology 101.');
task('Quest', '~|Demon Slayer|~ 1', 'Skills', undefined, { Attack: 12 });
change(chunk('12853-1', 'Monster', 'Jonny the beard'), 1);
change(chunk('12853-1', 'NPC', 'Jonny the beard'), undefined, 1);
task('Quest', '~|Shield of Arrav|~ 4', 'Description', 'Kill Jonny the Beard',
  'Pickpocket Jonny the beard at the Blue Moon Inn for the intel report.');
task('Quest', '~|Vampyre Slayer|~ 1', 'QuestPointsNeeded', undefined, 10);
task('Quest', '~|Demon Slayer|~ Complete the quest', 'XpReward',
  { 'Attack|Constitution|Strength|Defence|Ranged|Magicx3': 100 },
  { 'Attack|Constitution|Strength|Defence|Ranged|Magic|Necromancyx3': 500 });
task('Quest', '~|Vampyre Slayer|~ Complete the quest', 'XpReward',
  { 'Attack|Defence|Strength|Constitution|Magic|Ranged': 4825 },
  { 'Attack|Defence|Strength|Constitution|Magic|Ranged|Necromancy': 4825 });
task('Quest', '~|Eclipse of the Heart|~ 1', 'Description', 'Speak with Leela inside the Menaphos Throne Room',
  'Grandmaster quest. Speak with Leela inside the Menaphos Throne Room.');
for (const [skill, label] of [['Attack', 'Wield the ~|Vanquish (melee)|~'], ['Magic', 'Wield ~|vanquish (magic)|~'],
  ['Ranged', 'Wield a ~|vanquish (ranged)|~']]) retire(skill, label, 'Vanquish became cosmetic on 2 December 2026.');

change(['slayerMasterTasks', 'Jacquelyn', 'Ghosts'], { CombatLevel: 20, Weight: 10 });
const raptor = 'Receive a slayer assignment from ~|The Raptor|~';
task('Slayer', raptor, 'Level', 1, 75);
task('Slayer', raptor, 'Skills', { Combat: 35 }, { Combat: 110 });
for (const [monster, before, after] of [
  ['Grifolaroo', 82, 62], ['Grifolapine', 88, 68], ['Ganodermic runt', 95, 75],
  ['Ganodermic beast', 95, 75], ['The Magister', 115, 95],
]) {
  change(['slayerMonsters', monster], before, after);
  const label = monster === 'The Magister' ? 'Slay ~|the magister|~' : 'Slay a ~|' + monster.toLowerCase() + '|~';
  task('Slayer', label, 'Level', before, after);
}
for (const name of ['Crossing Over III', 'I Can Feel It In My Fingers', "It's Not Nice to Throw Things",
  'The Magister Competent Speed Killer', "That's My Soul", 'I Think You Forgot Something', 'The Magister Elite Speed Killer']) {
  const tier = name.includes('Elite') ? 'Elite' : 'Hard';
  change(['challenges', 'Diary', '~|Combat Mastery achievements#' + tier + '|~ ' + name, 'Skills', 'Slayer'], 115, 95);
}
task('Dungeoneering', 'Enter the ~|Edimmu resource dungeon|~', 'Level', 115, 92);
task('Diary', '~|Completionist achievements#Master Quest Cape|~ Scribblings of a Dragonkin',
  'Skills', { Dungeoneering: 115 }, { Dungeoneering: 92 });
task('Diary', '~|Skills achievements#Dungeoneering|~ Very Resourceful',
  'Skills', { Dungeoneering: 115 }, { Dungeoneering: 100 });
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
for (const town of ['Lumbridge', 'Al Kharid', 'Falador', 'Varrock'])
  change(['shopItems', town + ' General Store', 'Saw'], undefined, true);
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
// free. Both weapon recipes require 60 in both skills despite struct 53925.
const weapons = 'Craft a ~|splitbark|~ weapon or shield';
for (const skill of ['Crafting', 'Runecrafting']) {
  task(skill, weapons, 'Level', 40, 60);
  task(skill, weapons, 'Skills', { Runecrafting: '40' }, skill === 'Crafting' ? { Runecrafting: 60 } : { Crafting: 60 });
  task(skill, weapons, 'DisplayLabel', undefined, 'Craft a ~|splitbark|~ weapon');
  change(['skillItems', skill, 'Splitbark weapons', 'Splitbark shield'], { 1: 'Always' });
}
change(['challenges', 'Crafting', 'Craft a ~|splitbark shield|~'], undefined, {
  PickerId: 'rs3:task:crafting:splitbark-shield', NPCs: ['Wizard Jalarast'], Items: ['Bark*'],
  Level: 60, Primary: false, Output: 'Splitbark shield', Priority: 11, 'Not F2P': true,
});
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

// Only values which changed in the December item definitions. Weapon damage
// uses the existing tier conventions, independent of the level to equip.
const stat = (name, key, before, after) => change(['equipment', name, key], before, after);
for (const [name, tier, next, accuracy, newAccuracy, auto, newAuto, damage, newDamage] of [
  ['Silverlight', 6, 12, 160, 223, 73.5, 147, 57.6, 115.2],
  ['Avernic book', 6, 12, 160, 223, null, null, 28.8, 57.6],
  ['Avernic wand', 6, 12, 160, 223, null, null, 57.6, 115.2],
  ['Abyssal vine whip', 75, 80, 1694, 1924, 720, 768, 720, 768],
  ['Abyssal whip', 70, 75, 1486, 1694, 672, 720, 672, 720],
  ['Dark bow', 70, 75, 1486, 1694, 892.5, 956.3, 1008, 1080],
  ['Granite maul', 55, 65, 983, 1299, 1229.3, 1452.8, 792, 936],
  ['Bone blowpipe', 50, 70, 850, 1486, 720, 1008, 720, 1008],
  ['Quickbow', 10, 1, 202, 110, 183.8, 18.4, 144, 14.4],
  ['Keenblade', 10, 1, 202, 110, 223.5, 22.4, 144, 14.4],
  ...['air', 'water', 'earth', 'fire'].map(element => ['Mindspike (' + element + ')', 10, 1, 202, 110, null, null, 144, 14.4]),
]) {
  stat(name, 'tier', tier, next);
  stat(name, 'accuracy', accuracy, newAccuracy);
  if (auto !== null) stat(name, 'auto_damage', auto, newAuto);
  stat(name, 'ability_damage', damage, newDamage);
}
stat('Bronze hasta', 'auto_damage', 12.3, 91.9);
stat('Bronze hasta', 'ability_damage', 9.6, 48);
for (const [skill, name, label, before, after] of [
  ['Attack', 'Silverlight', 'Wield the ~|Silverlight|~', 1, 12],
  ['Magic', 'Avernic wand', 'Wield an ~|avernic wand|~', 1, 12],
  ['Magic', 'Avernic book', 'Wield an ~|avernic book|~', 1, 12],
  ['Ranged', 'Bone blowpipe', 'Wield a ~|bone blowpipe|~', 50, 70],
  ['Ranged', 'Quickbow', 'Wield a ~|quickbow|~', 5, 1],
  ['Attack', 'Keenblade', 'Wield a ~|keenblade|~', 5, 1],
  ['Magic', 'Mindspike', 'Wield a ~|mindspike|~', 5, 1],
]) {
  task(skill, label, 'Level', before, after);
  const names = name === 'Mindspike' ? ['air', 'water', 'earth', 'fire'].map(e => 'Mindspike (' + e + ')') : [name];
  for (const item of names) change(['equipment', item, 'requirements', skill], before, after);
}
task('Attack', 'Wield the ~|Silverlight|~', 'Not F2P', true);
for (const [name, before, after] of [
  ['Bronze defender', 15, 26], ['Iron defender', 20.2, 30], ['Steel defender', 31.6, 40.4],
  ['Black defender', 38.1, 46.8], ['Mithril defender', 45.4, 51.4], ['Adamant defender', 62.8, 63.2],
  ['Rune defender', 85, 76.2], ['Dragon defender', 113.2, 90.8],
  ...['Corrupted defender', 'Blighted rebounder', 'Tainted repriser'].map(n => [n, 148.6, 107.2]),
  ...['Ancient defender', 'Ancient lantern', 'Ancient repriser'].map(n => [n, 192.4, 125.6]),
  ...['Kalphite defender', 'Kalphite rebounder', 'Kalphite repriser'].map(n => [n, 245.8, 146.4]),
]) stat(name, 'armour', before, after);
for (let level = 10; level <= 90; level += 10) {
  const name = 'Milestone cape (' + level + ')';
  stat(name, 'armour', 4.5, 9.4);
  for (const style of ['melee', 'magic', 'ranged', 'necromancy']) stat(name, style + '_damage', style === 'necromancy' ? undefined : 0, 3.7);
}
for (const prefix of ['Trimmed', 'Custom-fit trimmed', 'Custom-fit trimmed spiked']) {
  const plain = prefix === 'Trimmed';
  for (const [piece, armour, next, strength, newStrength] of [
    ['boots', 114.3, 138.2, 14.3, 15.6], ['gloves', 114.3, 138.2, 14.3, 15.6],
    ['helm', 457.4, 553, 23, 25], ['platebody', 526, 635.9, plain ? 34.54 : 34.5, 37.5],
    ['platelegs', 503.1, 608.3, plain ? 31 : 28.7, 31.2],
  ]) {
    const name = prefix + ' masterwork melee ' + piece;
    stat(name, 'armour', armour, next);
    stat(name, 'melee_damage', strength, newStrength);
    stat(name, 'tier', 92, 99);
    change(['equipment', name, 'requirements', 'Defence'], 92, 99);
  }
}
task('Defence', 'Wear a piece of ~|trimmed masterwork melee armour|~', 'Level', 92, 99);
retire('Defence', 'Wear a piece of ~|pathfinder armour|~', 'Pathfinder equipment is cosmetic.');
for (const piece of ['bandana', 'body', 'chaps', 'boots', 'vambraces'])
  change(['equipment', 'Snakeskin ' + piece, 'requirements', 'Ranged'], 30);
task('Defence', 'Wear a piece of ~|snakeskin armour|~', 'Skills', { Ranged: 30 });
for (const label of ["Beckon at Varrock Dig Site, near the eastern winch (Blood'n'tar snelm (pointed), Snakeskin boots, Iron pickaxe)",
  'Jump for joy in Yanille bank (Iron crossbow, Adamant med helm, Snakeskin chaps)'])
  change(['challenges', 'Nonskill', label, 'Skills', 'Ranged'], 30);

// The former tutorial is quest 536. Keep its permanent ID and move its
// dependencies together, so one completion gives one point and unlocks
// exactly the same Archaeology tasks as before.
const tutorial = 'Complete the ~|Archaeology tutorial|~';
const archaeology = '~|Archaeology 101|~ Complete the quest';
const guild = ['13108-3', '13364', '13365-1'];
change(['challenges', 'Archaeology', tutorial], { Chunks: guild, Level: 1, Primary: true, Priority: 1 });
change(['challenges', 'Quest', archaeology], undefined, {
  PickerId: 'rs3:task:0000e0', BaseQuest: 'Archaeology 101', Chunks: guild, QuestPoints: 1,
  Description: 'Complete the Archaeology tutorial with Acting Guildmaster Reiniger.',
});
change(['quests', 'Archaeology 101'], undefined, '13108, 13364, 13365');
for (const id of guild) change(chunk(id, 'Quest', 'Archaeology 101'), undefined, id === guild[0] ? 'first' : 'step');
change(['taskUnlocks', 'Items', 'Cerificate of qualification (intern)^'],
  [{ [tutorial]: 'Archaeology' }], [{ [archaeology]: 'Quest' }]);

// Keep observed off-map completions importable. Neither an old seasonal map
// nor a skipped tutorial can be inferred from a mainland chunk.
for (const [id, title, reason] of [
  [534, "All Souls' Eve", 'The Harvest Hollow event ended on 1 November 2026. It required Necromancy! and Field of Screams.'],
  [535, 'Learning the Ropes', 'Tutorial Island is outside the chunk map. Experienced players can skip it.'],
]) change(['challenges', 'Quest', '~|' + title + '|~ Complete the quest'], undefined, {
  PickerId: 'rs3:task:quest:' + id, BaseQuest: title, QuestPoints: 0, NeverShow: true, ManualChecks: [reason],
});

// Quest 533 predates this refresh but was absent from the legacy picker.
// Its eastern route crosses the edge of the retained map. Accept a recorded
// finish without inventing a route or awarding points for the start alone.
const crimson = '~|Heralds of Crimson|~ Complete the quest';
change(['challenges', 'Quest', crimson], undefined, {
  PickerId: 'rs3:task:quest:533', BaseQuest: 'Heralds of Crimson', QuestPoints: 3, 'Not F2P': true,
  Tasks: { '~|Secrets of Amberfell|~ Complete the quest': 'Quest' }, Chunks: ['17716'],
  Skills: { Crafting: 51, Herblore: 55, Mining: 65, Smithing: 60 },
  Description: 'Start with Sorrel in Amberfell. The eastern route continues beyond the mapped area.',
  ManualChecks: ['Record completion of the full quest, including the story encounter in Shuruk-Ba.'],
});
change(chunk('17716', 'Quest', 'Heralds of Crimson'), undefined, 'first');
const questCapes = [mqc + 'Quest Cape', '~|Completionist achievements#Completionist Cape|~ Quest Cape'];
for (const cape of questCapes) {
  // The engine sums earnable rewards only. The retired tutorial's automatic
  // starting point is present in the game total but never earned here.
  task('Diary', cape, 'QuestPointsNeeded', 473, 476);
  for (const label of [archaeology, crimson]) change(['challenges', 'Diary', cape, 'Tasks', label], undefined, 'Quest');
}
const reaper = '~|Completionist achievements#Trimmed Completionist Cape|~ Reaper Crew';
change(['challenges', 'Diary', reaper, 'Tasks', crimson], undefined, 'Quest');
task('Diary', reaper, 'ManualChecks', undefined,
  ['Confirm a Ghrazi Blood Knights kill outside the Heralds of Crimson story encounter.']);

export const decemberUpdate = { schemaVersion: 1, id: 'december-update', version: '2026-12-02.v1', patches };

// Avoid copying entire archived equipment records or the bank list into
// source. Fingerprints refer to the prepared legacy records before deletion.
const cosmetics = {
  'Amulet of potency': '4fa9c62b53637d7e29cc6ef6c9c2ad0d792d8f75b2331b326f9af1fc14bfad7d',
  'Gift wrap scythe': 'ef580d4b58ce205708908017e74740f7644aa0e7f3a7a34e9607577c5096f23e',
  'Ornate katana': 'efbe5f4f3f1a187017866ec0f271360177add51b2524cea2e4f4c2b79f8fd7b1',
  'Pathfinder boots': '814576e608084d13d3421302d55567f8235017c1b2eb7cb40bb4c7f07fbf852a',
  'Pathfinder cape': 'ddf1f4179c238b4d63773e658fecced66eaddc4d24f05929d99d2433e045d65e',
  'Pathfinder gloves': '323c2756753fec4fc2da96554fd90b46496621e5c4a817c29e91a9761d157ce9',
  'Pathfinder hood': '1bc98509ced53b997f74639290b142c409be7157e8b18325168ef495b1922505',
  'Pathfinder jacket': 'd0a86afa3f256d26e74c504b7d43cec62272f221041cd1417a61e58686384811',
  'Pathfinder trousers': '0699dd8b3da18386282b3606b5b878b9ce24c412dcadb41963494f9861dac76b',
  'Ring of potency': '330fbbc1d54e94d2b499585e3b0cac0da80f55bd175d7ddf3c86fba83dd5c9a9',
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
  const references = [];
  for (const [category, tasks] of Object.entries(data.challenges)) {
    for (const [name, { Tasks }] of Object.entries(tasks)) {
      if (!Tasks || !Object.hasOwn(Tasks, tutorial) && !Object.hasOwn(Tasks, archaeology)) continue;
      if (category === 'Diary' && questCapes.includes(name)) continue; // New gates, already guarded above.
      references.push([category, name]);
      const path = ['challenges', category, name, 'Tasks'];
      if (Tasks[tutorial] === 'Archaeology' && !Object.hasOwn(Tasks, archaeology)) {
        edits.push(patch([...path, tutorial], 'Archaeology'), patch([...path, archaeology], undefined, 'Quest'));
      } else if (Tasks[archaeology] !== 'Quest' || Object.hasOwn(Tasks, tutorial)) {
        throw new TypeError('December tutorial dependency drift: ' + name);
      }
    }
  }
  if (hash(references.sort()) !== '229c6bcdbe8529aee96a83fa170611b3f67b1d7c2214b00cb7d4de439a26e268')
    throw new TypeError('December tutorial dependency set drift');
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
