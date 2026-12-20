import { writeRegistryJson } from './registry-lock.mjs';

// Operator suspensions of registry logins. They live beside the registry, like
// beta links, so the registry schema and every reader of it (rollback targets,
// installed backup tools) stay unchanged. A suspended login keeps its
// characters, maps and plugin keys; it cannot sign in, use a session or report.
export const LOGIN_SUSPENSION_FILE = 'login-suspensions.json';
export const LOGIN_SUSPENDED = 'This login is suspended. Its characters and maps are kept, but it cannot sign in or report from the game plugin. Contact the person who runs this beta if you think this is a mistake.';

const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);

export function createLoginSuspensions({ file, document = { schemaVersion: 1, accounts: [] }, now, poison }) {
  const bad = () => { throw new TypeError('Invalid login suspension store.'); };
  if (!document || Object.keys(document).some(k => !['schemaVersion', 'accounts'].includes(k)) || document.schemaVersion !== 1
    || !Array.isArray(document.accounts) || document.accounts.length > 100000) bad();
  const ids = new Set();
  for (const row of document.accounts) {
    if (!row || Object.keys(row).length !== 2 || !uuid(row.accountId) || ids.has(row.accountId) || typeof row.suspendedAt !== 'string' || !Number.isFinite(Date.parse(row.suspendedAt))) bad();
    ids.add(row.accountId);
  }
  let current = structuredClone(document);
  async function save(next) {
    try { await writeRegistryJson(file, next); current = next; }
    catch (error) { poison(); throw error; }
  }
  const find = accountId => current.accounts.find(row => row.accountId === accountId);
  return {
    has: accountId => Boolean(find(accountId)),
    get: accountId => structuredClone(find(accountId) ?? null),
    async suspend(accountId) {
      if (!find(accountId)) await save({ schemaVersion: 1, accounts: [...current.accounts, { accountId, suspendedAt: new Date(now()).toISOString() }] });
      return structuredClone(find(accountId));
    },
    async unsuspend(accountId) {
      if (find(accountId)) await save({ schemaVersion: 1, accounts: current.accounts.filter(row => row.accountId !== accountId) });
    },
  };
}
