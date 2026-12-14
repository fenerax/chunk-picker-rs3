# December 2026 game data review

This is the reviewed gameplay overlay for #425. The picker still uses the October data pack.
The December overlay applies to its reviewed legacy definitions after the
original corrections. Each changed value must match its old or new value.
The update leaves saved task keys and completion records in place.

## Evidence and decisions

- The map 28 object comparison at Gower Farm showed the former bank chest
  (112405) renamed to a placeholder. The Quest Portal (19750), Storage Chest
  (112406) and caravan (112407) disappeared. The noticeboard (19751) and
  spinning wheel (36970) remain. The October resource catalogue also supplied
  the chest at 3205, 3369, so its exact placement is excluded separately.
- The relocation list in #425 supplies the new areas. The December NPC
  definitions confirm that Cook Ramsey (14881) retains Trade and Tobias
  Bronzearms (14870) only has Talk to. The assignments to individual sections
  use the existing smithy, church, inn and village locations. NPC definitions
  alone do not establish spawn coordinates.
- Achievement 789 became A Brief Beef. Earlier completions count toward
  the beginner set. Achievement 797 now asks about the Draynor town crier's
  work. Both use their existing save keys. Trials of the Heart
  remains as achievement 2216, so retiring the equipment does not retire
  that achievement. The three Vanquish IDs 44176–44178 no longer supply
  equipment stats. The removed goals use the existing hidden, manually
  blocked retirement convention.
- December Crafting guide groups 53770–53772 and 53779 list the individual
  armour pieces. Carapace has level 40 Crafting and level 30 Defence in
  both guide 15383 and the item requirements. Splitbark armour is Members
  equipment. The orb and wand remain free, with level 60 Magic to wield.
  Both weapon pages and the maker agree on level 60 Crafting and Runecrafting
  despite the level 40 in guide 53925. The shield takes Crafting alone.
  Their damage values follow the existing tier 60 wand
  and orb convention. The cache gives their accuracy directly.
- The new inventories 7 and 25 confirm the Snakeskin and Carapace moves.
  General store inventory 3 has the distinctive bird snare and box trap.
  The six other matching inventories all gain rope and an incense burner.
  The store lists confirm saws in Lumbridge, Varrock, Al Kharid and Falador.
  Edgeville, Rimmington and Zanaris have none. No December inventory still
  lists Security book.
- The October and December map comparison covered 22 changed squares in the
  Anachronia area including 21 named squares. The comparison decoded 54
  squares with their neighbours, loaded 56 surrounding source squares for
  object clipping and checked 1,450 object definitions per snapshot.
  Placement records, closed walking masks, wall masks, component labels and
  border edges matched for all 22. This does not check server-side scripts.

## Quest and achievement review

The October and December quest snapshots contain 534 and 537 rows.
Comparing existing IDs found three moved start paths. Pirate's Treasure
stays in 12082 and Making History and Meeting History stay in 9780.
The other 21 routes reviewed against the patch notes and authored steps were
The Blood Pact, Cook's Assistant, The Restless Ghost, Sheep Shearer,
Imp Catcher, Shield of Arrav, Gertrude's Cat, Goblin Diplomacy, Gunnar's
Ground, Rune Mysteries, Rune Memories, Druidic Ritual, Wolf Whistle,
In Search of the Myreque, One Piercing Note, Priest in Peril, Myths of the
White Lands, Demon Slayer, Vampyre Slayer, Dragon Slayer and Desert Treasure.
All 24 routes cover the recorded step chunks. No new border crossing was
identified. The cache does not expose every server-side journal trigger.
Jonny is now pickpocketed in the same inn. Demon Slayer now needs 12 Attack,
Vampyre Slayer needs 10 quest points, and Eclipse of the Heart is Grandmaster.

Archaeology 101 replaces the tutorial and retains its permanent task ID.
Its 535 old dependencies and the intern certificate follow the new quest,
which awards one point. Both quest cape lists require all 476 earnable
points. The 477th point in the cache belongs to the discontinued Unstable
Foundations and is automatic in game. Tutorial Island
(Learning the Ropes) and Harvest Hollow (All Souls' Eve) use separate maps.
Accept recorded completions without an automatic mainland unlock or a goal
in the F2P finish line. Both are worth zero points. Heralds of Crimson
predates the refresh but was missing from the picker. It accepts recorded
completion for three points. The eastern part of its route is outside the
retained map. A story encounter does not satisfy Reaper Crew.

Of the 143 new achievements, 90 are Adventure Guide entries, 41 relate to
the Ghrazi encounter, eight are onboarding or clan entries, and four sit
in other categories. None are added as mandatory roll objectives. Guide
and onboarding prompts could duplicate existing goals. The cache does not
establish the off-map encounter route. Reaper Crew requires a separate
kill confirmation. The eight renamed existing achievements retain their
keys. Of the existing records, 176 had description changes and 41 had
encoded requirement changes, including renamed sub-achievements. These
counts overlap. The overlay corrects actionable differences where the
picker models the activity. It does not import every text or scoring change.

## Equipment, abilities and travel

The item comparison found 554 changed stat rows. Resolve a retained item
by its exact cache ID, or compare the named equipable variants and their
prior stats where the picker lacks that ID. The remaining review covered
80 matching equipment records with changed stats, including the 14 Carapace
and Splitbark pieces above. Ten lost all combat bonuses and were excluded
from equipment scoring. The other 70 were checked against the December
fields, along with five Snakeskin requirement-only changes. Do not count
alternate cache versions as separate usable gear. The October Wiki links
on item identities identify variants. They do not verify December stats.

The NPC review applies changed combat levels to matching variants only.
Slayer requirements have independent gates, including the Raptor,
Polypore creatures and the Magister. The current guide omits Regenerate
and the Constitution Special Attack row, retains Weapon Special Attack
as an action, and gives Bloodlust level 18 Attack. The level 1 tanning
entries add no materials or automatic training. The historical comparison
report and raw October endpoint stay reproducible.

Diango or a bank can reclaim earned quest lamps. The old Lorehound sources
grant nothing. The former Fara clue still uses 11575-1, now pointing to
Turael or Spria. Heriau remains at the Max Guild. The December cache
still has a Daemonheim marker and two wheel placements in Taverley, but the
release notes explicitly remove the boats, potato patch and spinning wheels.
Only the Daemonheim route was present in the transport catalogue. Remove
both its directions and its map line. Fred's wheel belongs in 12851-2.

## Sources and limits

Compared local October and 3 December extracts. Additional facts adapted
from RuneScape Wiki contributors under [CC BY-NC-SA 3.0](https://creativecommons.org/licenses/by-nc-sa/3.0/).
The following revision links identify the evidence used to resolve conflicts.

- [Mega-Patch Notes](https://runescape.wiki/w/Special:PermanentLink/37325537),
  [A Brief Beef](https://runescape.wiki/w/Special:PermanentLink/37321797),
  [Hear Ye, Hear Ye!](https://runescape.wiki/w/Special:PermanentLink/37333940),
  [clue 33267](https://runescape.wiki/w/Special:PermanentLink/37340404),
  [Heriau](https://runescape.wiki/w/Special:PermanentLink/37341903) and
  [Storage Chest](https://runescape.wiki/w/Special:PermanentLink/37323802).
- [Demon Slayer](https://runescape.wiki/w/Special:PermanentLink/37332649),
  [Vampyre Slayer](https://runescape.wiki/w/Special:PermanentLink/37332666),
  [Jonny](https://runescape.wiki/w/Special:PermanentLink/37341534),
  [Archaeology 101](https://runescape.wiki/w/Special:PermanentLink/37341857),
  [Learning the Ropes](https://runescape.wiki/w/Special:PermanentLink/37322702),
  [All Souls' Eve](https://runescape.wiki/w/Special:PermanentLink/37289033),
  [Heralds of Crimson](https://runescape.wiki/w/Special:PermanentLink/37336503) and
  [Ghrazi Blood Knights](https://runescape.wiki/w/Special:PermanentLink/37342068).
- [Wand](https://runescape.wiki/w/Special:PermanentLink/37339781),
  [orb](https://runescape.wiki/w/Special:PermanentLink/37339783),
  [shield](https://runescape.wiki/w/Special:PermanentLink/37339762),
  [Edimmu dungeon](https://runescape.wiki/w/Special:PermanentLink/37313573),
  [Magister](https://runescape.wiki/w/Special:PermanentLink/37331720) and
  [Bloodlust](https://runescape.wiki/w/Special:PermanentLink/37323898).
- General stores in [Lumbridge](https://runescape.wiki/w/Special:PermanentLink/37337814),
  [Varrock](https://runescape.wiki/w/Special:PermanentLink/37337997),
  [Falador](https://runescape.wiki/w/Special:PermanentLink/37337767) and
  [Al Kharid](https://runescape.wiki/w/Special:PermanentLink/37337684).

The full December snapshot has not replaced the pinned pack. Its new
groupings, extra item variants, uncatalogued NPCs and shop evidence remain
separate. Review the overlay again when selecting a newer pack.
