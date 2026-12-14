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

The audit of the remaining 643 eligible regions still reports six blank
overview cells. Each native tile contains exactly one non-ocean pixel.
These are 12334, 12335, 14617, 14873, 14902 and 17431. They have upper
plane data, and 14902 has a reviewed ship entry. Their gameplay status
needs separate confirmation. The audit deliberately keeps flagging them.
