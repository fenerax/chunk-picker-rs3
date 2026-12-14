# Jewellery teleports and partner access

The full-game catalogue adds nine Members destinations to the October v2
snapshot. The overlay in `app/data/transport-jewellery.mjs` runs on the
server and in the browser. It leaves the historical data and independent
open datasets unchanged.

| Item and evidence | Full charges | Verified surface destinations |
| --- | ---: | --- |
| [Enlightened amulet](https://runescape.wiki/w/Enlightened_amulet?oldid=37256192) | 5 | Desert Bandit Camp entrance, Lumbridge Swamp |
| [Ring of duelling](https://runescape.wiki/w/Ring_of_duelling?oldid=37239843) | 8 | Castle Wars, Warforge |
| [Amulet of glory](https://runescape.wiki/w/Amulet_of_glory?oldid=37239595) | 4 | Edgeville, Karamja, Draynor Village, Al Kharid |
| [Games necklace](https://runescape.wiki/w/Games_necklace?oldid=37338038) | 8 | Barbarian Outpost |

The overlay records the Wiki revision, content and coordinate hashes, and
the decoded walking component at the map marker. The catalogue test checks
the public collision masks independently. These are evidence-backed planning
routes. No in-game travel was observed.

## What connects the two maps

The amulet lands at (3168, 2993) in chunk **12590**. The Bandit Camp
lodestone is in **12846**. A player can reach a partner by another route and
use a single amulet charge to return to 12590 if it connects to their own
walking area. Each player needs their own affordable round trip.

In **Info → Teleports → Jewellery charges**, enter the remaining uses available
to the selected player, including accessible group stock. All destinations on
one item share the same count. The planner checks both legs together without
spending charges or copying a partner's count. A plain glory can be empty, so
only confirmed charges qualify. The other items crumble on their last use.
The automatic supply calculation runs with transport disabled to prevent a
teleport from providing its own ingredients.

[Sedimentary](https://runescape.wiki/w/Sedimentary_geode?oldid=37258373) and
[igneous](https://runescape.wiki/w/Igneous_geode?oldid=37258374) geodes are
possible by-products of the listed rocks. The mining chance remains unknown.
Opening a geode can yield uncut red topaz (15/200 or 7/100 respectively).
The existing cutting, silver jewellery and stringing recipes lead to a
[topaz amulet](https://runescape.wiki/w/Topaz_amulet?oldid=37256177).
Correcting the Lvl-3 Enchant output spelling links that recipe to the teleport
without changing the task ID.

## Limits

- The [Edgeville](https://runescape.wiki/w/Edgeville_lodestone?oldid=37319270)
  and [Lumbridge](https://runescape.wiki/w/Lumbridge_lodestone?oldid=37319265)
  lodestone markers do not identify walkable landing tiles in the current
  collision masks. A player who has verified the landing and the walk can
  add a custom teleport. Activation alone cannot establish a walking link.
- The planner assumes ordinary non-PvP travel. An explicit blocked origin
  prevents automatic jewellery travel. The model does not track PvP state or
  the Wilderness level at each departure. The Graveyard of Shadows destination
  is excluded pending support for its warning. Het’s Oasis lacks a walkable
  marker in the current mask.
- A discovered charge source describes what a player can obtain. It does
  not read the bank, reserve group supplies or predict time to obtain an item.
