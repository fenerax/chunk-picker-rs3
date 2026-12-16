# Source Chunk review for the first beta session

**Keep the reviewed picker data and existing save decoder.** The December 16
comparison found conflicting task codes. No rows were adopted. Both original
picker import options should stay off while the owner settles permission and
import plans with the maintainer in [#379](https://github.com/fenerax/chunk-picker-rs3/issues/379).

## What testers may notice

1. **Quest steps and eastern areas.** Of four added quest-table entries,
   Archaeology 101 already has a local completion task with the tutorial's
   identity. The same three base chunks appear in a different order upstream.
   Heralds of Crimson already has a manual completion task here. Four areas in
   the new route are absent from the frozen chunk table. A Tangled Web
   (Archaeology mystery, 13 task rows) and Bogolin Dichromacy (lore activity,
   8 rows) have no matching quest steps in our prepared data.
   Both depend on new geography. Verify the missing connections before adding
   the steps. Do not add four more quest completions to the picker.
2. **Tools and task availability.** Of 3,609 tasks with changed item lists,
   1,693 previously had no list. Of those, 1,264 now mention a spade, including
   1,247 in the Nonskill category. Leaping fish now list a Barbarian rod as
   well as a changed bait entry. Check tool-belt availability, category rules
   and other sources before treating these as missing requirements. For a
   disputed task, record the task, chunk, membership, rules and available tools.
   Review tool additions independently of spelling fixes. The upstream
   Lumbridge painting task adds a saw and hammer but still asks for
   `Lumbirdge painting`. Copying that list would undo the local item fix.
3. **Shops and equipment.** Lowe's Archery Emporium conflicts with reviewed
   stock. The audit also flagged 55 equipment targets, two combat guide
   corrections and one metadata correction. Verify these against game evidence
   before replacing local values.

## Why a bulk update would risk saved progress

The two new ambiguous codes are `t_120951` (oak chair and elder longbow)
and `t_123622` (spider egg and snape grass seed). The Arch-Glacor
cannonball entry has the malformed code `t_~54025`. Keep it unresolved.
Seven existing labels changed code. The audit also found 1,015 associations
that reuse a historical code. Preserve historical decoding and require a
reviewed mapping before transferring progress.

## Evidence and limits

The [offline workflow](../original-data-updates.md) compared the two public
files last modified December 8 against the October 13 selection of `98a3bdc`.
The local capture and full reports remain outside Git. To reproduce with
the same capture, run `node scripts/compare-original-data.mjs --date 2026-12-16`
without fetching or adopting. Verify these SHA-256 values first.

| Input | SHA-256 |
| --- | --- |
| Definitions | `9b96af3e979504663e357f52dcf9a34732bbf62e372ce726f171102e111600c6` |
| Task map | `fa0935877cf0dcc3d97366b9a86f24e9aff6c516ac1120f06ecca0e85df72187` |

| Raw view | Added | Removed | Changed |
| --- | ---: | ---: | ---: |
| Tasks by category and label | 713 | 628 | 6,666 |
| Chunks and interiors | 52 | 20 | 254 |
| Items | 96 | 64 | 1,006 |
| Monsters | 21 | 36 | 116 |
| Shops | 10 | 4 | 44 |
| Quest table | 4 | 0 | 19 |
| Skill methods | 76 | 142 | 55 |
| Legacy task labels | 2,261 | 5,106 | 7 |

The 3,473 conflict entries include 2,382 references from pinned source
policies. Several files can refer to one target. Raw views overlap, and
renames can appear as a removal and an addition.

To check overlap with local repairs, run the selected `duo-legacy` definitions
through `createDefinitionPipeline().prepareServerDefinitions` as in
`tests/december-update.test.mjs`. For each changed task, compare its reported
JSON field paths to the prepared record under the same category and label.
Of 6,666 rows, 531 match upstream at every changed path, including 525
identical whole records. Another 45 have at least one value different from
both the frozen and incoming values. These merit individual review.

Separately, compare the value at each of the 528 distinct paths in
`decemberUpdate.patches` with the captured definitions using deep equality.
168 match the [reviewed December result](december-game-update.md), 296 match
the pre-change value and 64 match neither. Missing fields compare as
undefined. Order, wording and local IDs can differ even when gameplay agrees.
This check excludes other overlays, runtime rules and generated tasks.
Use the figures to choose cases to verify in game, never as a bug count.
