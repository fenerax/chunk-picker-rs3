import { writeRegistryJson } from './registry-lock.mjs';
import { REGISTRY_ACCOUNT as ACCOUNT } from './registry-legacy.mjs';

// One explicit usage-count choice per registry login. It sits beside the
// registry instead of inside it, so earlier releases still open the registry.
export const USAGE_PREFERENCE_FILE = 'usage-preferences.json';
const MAX_CHOICES = 100000;

export function createUsagePreferences({ file, document = { schemaVersion: 1, choices: [] }, poison = () => {} }) {
  const bad = () => { throw new TypeError('Invalid usage preference store.'); };
  if (!document || typeof document !== 'object' || Object.keys(document).length !== 2 || document.schemaVersion !== 1
    || !Array.isArray(document.choices) || document.choices.length > MAX_CHOICES) bad();
  const choices = new Map();
  for (const row of document.choices) {
    if (!row || typeof row !== 'object' || Object.keys(row).length !== 2 || !ACCOUNT.test(row.accountId)
      || typeof row.enabled !== 'boolean' || choices.has(row.accountId)) bad();
    choices.set(row.accountId, row.enabled);
  }
  const serialize = map => ({ schemaVersion: 1, choices: [...map].map(([accountId, enabled]) => ({ accountId, enabled })) });
  async function save(next) {
    try { await writeRegistryJson(file, serialize(next)); }
    catch (error) { poison(); throw error; }
    choices.clear(); for (const [id, value] of next) choices.set(id, value);
  }
  return {
    /** The explicit choice, or undefined when the login never chose. */
    get(accountId) { return choices.get(accountId); },
    async set(accountId, enabled, exists) {
      if (!ACCOUNT.test(accountId) || typeof enabled !== 'boolean') throw new TypeError('Usage preference needs a login and a boolean.');
      const next = new Map([...choices].filter(([id]) => exists(id)));
      next.set(accountId, enabled);
      if (next.size > MAX_CHOICES) throw Object.assign(new Error('The usage preference limit has been reached.'), { status: 409 });
      await save(next);
    },
    /** Drops choices of logins that no longer exist. Writes only when something changed. */
    async prune(exists) {
      const next = new Map([...choices].filter(([id]) => exists(id)));
      if (next.size !== choices.size) await save(next);
    },
  };
}
