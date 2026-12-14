# Surface artwork and roll eligibility

Run the offline audit on an installed optimized terrain manifest with the
full dataset selected. It needs Node.js and Python with Pillow. It reads
the local game definitions and terrain bundle without fetching any assets.

```sh
python scripts/audit-terrain-coverage.py <asset-root>/<terrain-directory>/manifest.json
```

The default check uses the picker's actual surface eligibility, including
typed entrances. Passing `--walking <cache-walkability-file>` checks every
raw positive collision count instead, including isolated regions. The audit
verifies artwork hashes, composites transparency onto shared ocean and checks
each tile and its corresponding 64-pixel overview cell. It exits nonzero
when either view lacks visible pixels. A report calls for review before
changing walking rules.

## December review of #430

Both October and December snapshots show land east of Nardah. Region 13869
has 728 non-water surface tiles and 653 walkable tiles. Region 13870 has
1,529 non-water surface tiles and 1,413 walkable tiles. The border from
13613 has 63 portals into 13869. Eight continue into 13870.

Both regions showed coastline in the cache PNG, community PNG, optimized
WebP and overview. A local browser drew both with the real terrain renderer
using original or optimized assets, in colour and desaturated, at zoom
0.25, 0.5, 0.75, 1 and 2. The reported solid blue view remains unreproduced.
The exporter's sample sheet now includes both regions.

Three unnamed squares near the icebergs, 10302, 10303 and 10815, had
no artwork at either resolution. Both cache snapshots put all 4,096
surface tiles under water with no upper floor or placed objects. None
had a typed entry. The picker now excludes these three on the audited
walkability snapshot. It keeps their IDs for existing saves.

Six further cells had only one non-ocean pixel at native resolution and
no artwork in the overview. Both snapshots report water over all 4,096
surface tiles in each region. Inspecting the upper planes distinguishes
empty height records from actual floor materials.

| Region | Walkable tiles in the mask | Finding |
| --- | ---: | --- |
| 12334 | 4,096 | No upper materials or objects. The portals led across water to the old islands. |
| 12335 | 4,096 | Only the old Anima Islands label remains. No objects or upper floor materials. |
| 14617 | 1 | Single portal into 14873, no other connection. |
| 14873 | 3,782 | Only the return to 14617. No upper materials, named objects or entrance. |
| 17431 | 7 | Two components on open water with no upper materials or objects. |
| 14902 | 34 | Bill Teach's ship has a typed entry from 14646-1, masts, a climbing net and deck materials. |

The first five are excluded only for the reviewed collision snapshot.
Existing region IDs still resolve. The archived optimized bundle has one
missing overview among 638 eligible regions, the deck of The Adventurous
in 14902. The v5 browser renderer restores it on the map and in the chunk
crop. The browser check sampled the original and optimized bundles at all
five zooms listed above, in colour and grayscale.

The offline exporter uses the same footprint for the two reviewed source
image hashes in 14902 and records the correction in the tile provenance.
The highest non-empty overlay at each point on planes 1 and 2 determines
the footprint. Overlay 61 covers the deck and overlay 42 marks five
details. The colours are illustrative. The rebuilt bundle passed the
artwork audit for all 638 eligible regions at native and overview sizes.
Collision and archived images are unchanged.
