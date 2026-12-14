# December 2026 game data review

This is a partial update for #425. The picker still uses the October data pack.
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
- The updated achievement list omits Herald the Dawn. Trials of the Heart
  remains as achievement 2216, so retiring the equipment does not retire
  that achievement. The three Vanquish IDs 44176–44178 no longer supply
  equipment stats. The removed goals use the existing hidden, manually
  blocked retirement convention.
- December Crafting guide groups 53770–53772 and 53779 list the individual
  armour pieces. Carapace has level 40 Crafting and level 30 Defence in
  both guide 15383 and the item requirements. Splitbark armour is Members
  equipment. The orb and wand remain free, with level 60 Magic and level
  40 Runecrafting. Their damage values follow the existing tier 60 wand
  and orb convention. The cache gives their accuracy directly.
- The new inventories 7 and 25 confirm the Snakeskin and Carapace moves.
  General store inventory 3 has the distinctive bird snare and box trap.
  The six other matching inventories all gain rope and an incense burner.
  Saw availability differs among those six, so the overlay only adds the
  confirmed Lumbridge saw. No December inventory still lists Security book.
- The October and December map comparison covered 22 changed squares in the
  Anachronia area including 21 named squares. The comparison decoded 54
  squares with their neighbours, loaded 56 surrounding source squares for
  object clipping and checked 1,450 object definitions per snapshot.
  Placement records, closed walking masks, wall masks, component labels and
  border edges matched for all 22. This does not check server-side scripts.

## Remaining work before replacing the pack

Reconcile the new quest and achievement lists with permanent identities,
check changed quest steps, and decide which Adventure Guide entries become
mandatory. Check the remaining equipment, combat, training and shop records
against the extracted data. In particular, confirm the individual general
store inventory IDs, the Splitbark shield production method, Diango's storage
access, Daily Challenge clue replacements and the Burthorpe travel changes.
The December map still contains a Daemonheim boat marker at 11573. A marker
alone does not confirm a working boat. The static skill guide catalogue and
the original shop evidence remain historical until a new pack is reviewed.
