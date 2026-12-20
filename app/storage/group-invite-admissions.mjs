import { writeRegistryJson } from './registry-lock.mjs';

// Under invite-only admission a group invitation creates at most one new login.
// This record lives beside the registry, like beta links, so the registry
// schema and every reader of it (rollback targets, installed backup tools) stay
// unchanged. Only invitations recorded here at issue time can admit a new login:
// links issued by an earlier release, or while one was running, still let
// existing logins accept them but cannot create a login.
export const GROUP_INVITE_ADMISSION_FILE = 'group-invite-admissions.json';
export const INVITATION_USED_FOR_LOGIN = 'This invitation was already used to create a login. Ask the person who invited you for a new invitation.';
// An accepted invitation may have been used by an existing login, so it does not claim a login was created.
export const INVITATION_ALREADY_ACCEPTED = 'This invitation was already used. Ask the person who invited you for a new invitation.';
export const INVITATION_FOR_EXISTING_LOGINS = 'This invitation can only be accepted with a login you already have. Sign in with that login, or ask the person who invited you for a new invitation.';

const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const refuse = message => { throw Object.assign(new Error(message), { status: 403 }); };

export function createGroupInviteAdmissions({ file, document = { schemaVersion: 1, invites: [] }, poison }) {
  const bad = () => { throw new TypeError('Invalid group invitation admission store.'); };
  if (!document || Object.keys(document).some(k => !['schemaVersion', 'invites'].includes(k)) || document.schemaVersion !== 1
    || !Array.isArray(document.invites) || document.invites.length > 20000) bad();
  const ids = new Set();
  for (const i of document.invites) {
    if (!i || Object.keys(i).length !== 3 || Object.keys(i).some(k => !['id', 'status', 'accountId'].includes(k)) || !uuid(i.id) || ids.has(i.id)
      || !['open', 'admitting', 'admitted'].includes(i.status) || (i.status === 'open' ? i.accountId !== null : !uuid(i.accountId))) bad();
    ids.add(i.id);
  }
  let current = structuredClone(document);
  async function save(next) {
    try { await writeRegistryJson(file, next); current = next; }
    catch (error) { poison(); throw error; }
  }
  // Rows for invitations that are no longer pending cannot admit anyone.
  const kept = live => current.invites.filter(i => live(i.id));
  return {
    // Before persisting a login: refuse unless this invitation may still admit one.
    check(id) {
      const i = current.invites.find(i => i.id === id);
      if (!i) refuse(INVITATION_FOR_EXISTING_LOGINS);
      if (i.status !== 'open') refuse(INVITATION_USED_FOR_LOGIN);
    },
    async record(id, live) {
      if (current.invites.some(i => i.id === id)) return;
      await save({ schemaVersion: 1, invites: [...kept(live), { id, status: 'open', accountId: null }] });
    },
    // Durable before the login commit; a crash afterwards fails closed until recovery.
    async begin(id, accountId) {
      this.check(id);
      await save({ ...current, invites: current.invites.map(i => i.id === id ? { ...i, status: 'admitting', accountId } : i) });
    },
    // Settle interrupted admissions. A committed login keeps the binding for
    // good, even if that login is later deleted; an uncommitted one reopens it.
    async recover(accountExists, live) {
      const invites = kept(live).map(i => i.status !== 'admitting' ? i
        : accountExists(i.accountId) ? { ...i, status: 'admitted' } : { ...i, status: 'open', accountId: null });
      if (JSON.stringify(invites) !== JSON.stringify(current.invites)) await save({ schemaVersion: 1, invites });
    },
  };
}
