export const availabilityEntryPattern = /\/(?:app|main)\.mjs(?:\?.*)?$/;

// The bundled and standalone entries both create the screen inside a factory.
// Attach the probe there, without starting another picker or changing production.
export function instrumentAvailabilityEntry(source) {
  const marker = 'const screen = createScreenContext();';
  if (!source.includes(marker) || source.indexOf(marker) !== source.lastIndexOf(marker)) {
    throw new Error('Expected one picker screen in the availability benchmark entry');
  }
  return source.replace(marker, `${marker}\nglobalThis.__availabilityPerfScreen = screen;`);
}
