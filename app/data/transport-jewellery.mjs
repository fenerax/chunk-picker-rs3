// Reviewed 2026-12-12. Only explicit surface teleport markers with an exact
// plane-0 walking witness qualify. The region index points into the pinned
// collision export. Public banking masks independently reproduce the labels.
const maskSha256 = 'd553ed49ce12254d197e82abe673279f3bb1ede5eb34098cf0376e68bd67fdf6';
const runtimeSha256 = '2a6acb3b9a2a45eac73cfb543f1d63d2d733310b2e03d5b2bf2f40fa7b41130e';
const jewellery = [
  { item: 'Enlightened amulet', full: 5, revisionId: 37256192,
    contentSha256: '87425a7bb274922b220248136a2495852db373731a62ff172c1648e098b936ff',
    destinations: [
      { name: 'Desert Bandit Camp entrance', x: 3168, y: 2993, regionIndex: 1024, label: 1,
        coordinateSha256: '0ede97095a22230b25297dc809f1736fda896c9287c50c4d6f4526477f366286' },
      { name: 'Lumbridge Swamp', x: 3216, y: 3180, regionIndex: 1077, label: 1,
        coordinateSha256: '759d9d1a82b5855e93836f5c748d188b16bb73be16cb11193da74e6de0817a0f' },
    ] },
  { item: 'Ring of duelling', full: 8, revisionId: 37239843,
    contentSha256: '840b2ac24011fc3f3e8f09a6b78cc19815f484a1905db52a930523c73ba489c1',
    destinations: [
      { name: 'Castle Wars', x: 2442, y: 3089, regionIndex: 476, label: 1,
        coordinateSha256: '071c743b6c02e8dc6a69aa0708de38a8fbe4d46ce367c8a89275c6abdd1d8165' },
      { name: 'Warforge', x: 2413, y: 2847, regionIndex: 422, label: 1,
        coordinateSha256: '2510ab93ce22bcf8c5d4b2925b67fa48740c9cc677b3307ea7c30f6b6ac6fe95' },
    ] },
  { item: 'Amulet of glory', full: 4, revisionId: 37239595,
    contentSha256: 'ef0aa370d63a11fa4e05d634cc9071c9c62b7fa0f677fae3680cdcfb9ec48454',
    destinations: [
      { name: 'Edgeville', x: 3087, y: 3496, regionIndex: 982, label: 1,
        coordinateSha256: 'b18e28b5bd43a6a4e174af4bfde055ac2333ecd0942551a02b1f6c42a402fa4d' },
      { name: 'Karamja', x: 2918, y: 3176, regionIndex: 827, label: 1,
        coordinateSha256: '9a74792f9b00771e5cd87c0840964b3369c7b5b2859fb9571668afe7d6eff093' },
      { name: 'Draynor Village', x: 3080, y: 3250, regionIndex: 978, label: 1,
        coordinateSha256: '56a353a01531eccc5101f6e8527be3997023e7b9ccacd1321577f4eb2e83e118' },
      { name: 'Al Kharid', x: 3305, y: 3123, regionIndex: 1126, label: 10,
        coordinateSha256: 'e6b30e4d16452f73da9a86382e7b5f88fcfeb6fdc881433122a107abe3f68eec' },
    ] },
  { item: 'Games necklace', full: 8, revisionId: 37338038,
    contentSha256: '530f79cb1b61f3a729b2af8ca04a4d09d0595ae641a0b64a7e6fbfe38d89c7b0',
    destinations: [
      { name: 'Barbarian Outpost', x: 2520, y: 3571, regionIndex: 533, label: 1,
        coordinateSha256: '993b4f1ecb7098e93372fd8b14749d4a94cc45c34a07aafd806a6862a1708766' },
    ] },
];

// The full game's existing packs are immutable. Apply this extension to the
// reviewed baseline in both server and browser, never to an independent pack.
export function withJewelleryRoutes(base) {
  if (base.version !== '2026-10-09.v2') return base;
  const stations = [...base.stations], routes = [...base.routes];
  for (const { item, full, revisionId, contentSha256, destinations } of jewellery) {
    const url = `https://runescape.wiki/w/${item.replaceAll(' ', '_')}?oldid=${revisionId}`;
    // A plain glory can be empty. The other three crumble on the last use,
    // so even an unspecified one proves at least one use. Every destination
    // on the same item must debit the same resource in the journey solver.
    const resource = item === 'Amulet of glory' ? 'Amulet of glory charge' : item;
    for (const { name, x, y, regionIndex, label, coordinateSha256 } of destinations) {
      const id = 'item--' + `${item} ${name}`.toLowerCase().replaceAll(' ', '-');
      const stationId = `teleport-${id}`, chunkId = String((x >> 6) * 256 + (y >> 6));
      const coordinates = { x, y, plane: 0, mapId: 28 };
      if (routes.some(row => row.id === id) || stations.some(row => row.id === stationId))
        throw new Error(`Duplicate jewellery teleport: ${id}`);
      stations.push({ id: stationId, name, ...coordinates, chunkId,
        coordinateEvidence: { kind: 'wiki-teleport-map', url, role: 'wiki-teleport-destination-map' },
        componentWitness: { stationId, ...coordinates, componentId: `${chunkId}-${1000000 + label}`, maskSha256, runtimeSha256,
          evidence: { kind: 'exact-decoded-mask-tile', file: 'walkability.v1.json.gz', pointer: `/regions/${regionIndex}/masks/components`,
            encoding: 'base64-u16le', order: 'x*64+z', offsetBytes: ((x % 64) * 64 + y % 64) * 2, label,
            sourcePlane: 0, sourceShift: 0, encodedLabelBytes: [label & 255, label >> 8] } } });
      routes.push({ id, name: `${item} to ${name}`, kind: 'teleport', from: null, to: stationId,
        bidirectional: false, members: true, f2p: false, consumable: true,
        requirements: { levels: {}, quests: [], items: [{ name: resource, quantity: 1, consumed: true }],
          fare: null, conditions: ['teleport-origin-permitted'], confirmations: [] },
        automatic: { type: 'item-teleport', jewellery: { item, full, resource } },
        provenance: [{ kind: 'wiki', url, detail: `One charge per use. A fully charged ${item} has ${full} charges.` }],
        unknowns: [], notes: [], rollDestination: { ...coordinates, chunkId, stationId,
          evidence: { kind: 'verified-teleport-destination-chunk', url, revisionId, coordinateSha256,
            sourceKind: 'wiki-explicit-teleport-map', sourcePointer: 'Main-slot wikitext / Teleport map template', sourceSha256: contentSha256 } } });
    }
  }
  const added = routes.length - base.routes.length, { summary } = base, { teleport } = summary.byKind;
  const exclusions = base.automaticTeleportExclusions.map(row => row.name.startsWith('Ring of duelling, Games necklace, Amulet of glory, ')
    ? { ...row, name: 'Wicked hood, Goblin village sphere', sources: row.sources.filter(source => /Wicked_hood|Goblin_village_sphere/.test(source.url)) } : row);
  return { ...base, version: '2026-12-12.v1', reviewedOn: '2026-12-12', stations, routes, automaticTeleportExclusions: exclusions,
    summary: { ...summary, stations: stations.length, routes: routes.length, members: summary.members + added,
      byKind: { ...summary.byKind, teleport: { ...teleport, total: teleport.total + added, members: teleport.members + added } } } };
}
