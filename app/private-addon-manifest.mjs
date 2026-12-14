const digest = /^[a-f0-9]{64}$/;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = () => { throw Object.assign(new Error('Invalid installed private add-on. Restart with the pinned installation.'), { code: 'PRIVATE_ADDON_INVALID' }); };
export const privateAddonServerEntry = 'server/original-sync.mjs';
export const privateAddonBrowserEntry = 'app/web/original-sync.mjs';
export const privateGalleryFiles = Object.freeze(['gallery.html', 'gallery.mjs', 'gallery.css', 'gallery-catalogue.mjs',
  'gallery-preview.mjs', 'gallery-capture.mjs', 'gallery-fixtures.mjs', 'gallery-fixture-data.json',
  'gallery-safety.mjs', 'gallery-usage.mjs', 'gallery-usage-fixture.mjs']);

/** Executable operator code is separate from data-only profiles and packs. */
export function validatePrivateAddon(value) {
  if (!plain(value) || value.schemaVersion !== 1 || !plain(value.features) || !Array.isArray(value.files)
    || Object.keys(value).some(key => !['schemaVersion', 'features', 'files'].includes(key))
    || Object.keys(value.features).some(key => !['originalSync', 'gallery', 'projectUpdates', 'bankingInteriors'].includes(key))) fail();
  const required = new Set();
  const { originalSync, gallery, projectUpdates, bankingInteriors } = value.features;
  if (originalSync !== undefined) {
    if (!plain(originalSync) || Object.keys(originalSync).length !== 2
      || originalSync.server !== privateAddonServerEntry || originalSync.browser !== privateAddonBrowserEntry) fail();
    required.add(privateAddonServerEntry); required.add(privateAddonBrowserEntry);
  }
  if (gallery !== undefined) {
    if (gallery !== true) fail();
    for (const filename of privateGalleryFiles) required.add(`app/web/${filename}`);
  }
  if (projectUpdates !== undefined) {
    if (projectUpdates !== true) fail();
    required.add('app/data/changelog.json'); required.add('app/data/roadmap.json');
  }
  // Optional calculator evidence never supplies access edges or dataset inputs.
  if (bankingInteriors !== undefined) {
    if (bankingInteriors !== true) fail();
    required.add('app/data/banking-interiors.json');
  }
  if (!required.size || value.files.length !== required.size) fail();
  const seen = new Set();
  for (const file of value.files) {
    if (!plain(file) || Object.keys(file).length !== 2 || !required.has(file.path) || seen.has(file.path) || !digest.test(file.sha256 ?? '')) fail();
    seen.add(file.path); Object.freeze(file);
  }
  if (originalSync) Object.freeze(originalSync);
  Object.freeze(value.files); Object.freeze(value.features);
  return Object.freeze(value);
}
