import { withStoreWrite } from './snapshot.mjs';
import { LOGIN_SUSPENDED } from './login-suspensions.mjs';
import { open, readFile, rm } from 'node:fs/promises';
import { publishFile, warnDurability } from './publication.mjs';
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { generateToken } from '../security/tokens.mjs';
import path from 'node:path';
import { loadGameDefaults } from '../game-defaults.mjs';

const COOKIE = 'duo_access';
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const HASH = /^[a-f0-9]{64}$/;
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_SESSIONS_PER_LOGIN = 10;
export const MAX_GLOBAL_SESSIONS = 40000;
const hash = token => createHash('sha256').update(token).digest('hex');
const error = (status, message) => Object.assign(new Error(message), { status });
function equals(one, two) {
  if (typeof one !== 'string' || typeof two !== 'string') return false;
  const a = Buffer.from(one), b = Buffer.from(two);
  return a.length === b.length && timingSafeEqual(a, b);
}
const safeText = value => value.replace(/(?:\/|%2f)join(?:\/|%2f)[^\s"'<>?#\\]*/gi, '/join/[redacted]');
function publicInvite({ tokenHash, ...invite }) { return { ...invite, label: safeText(invite.label), viewer: invite.viewer ?? false }; }
function label(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80 || /[\u0000-\u001f\u007f-\u009f]/.test(value)) throw error(400, 'Use an invite label from 1 to 80 characters.');
  return value.trim();
}
const MEMBER = /^[A-Za-z0-9_-]{1,64}$/;
const UUID = /^[a-f0-9-]{36}$/;
const PROVIDERS = new Set(['discord', 'google']);
function memberId(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !MEMBER.test(value)) throw error(400, 'Choose a known player for the invite.');
  return value;
}
function validDate(value) { return typeof value === 'string' && Number.isFinite(Date.parse(value)); }
export function validateInviteStore(document) {
  if (!document || Object.keys(document).some(key => !['schemaVersion', 'invites', 'sessions'].includes(key)) || document.schemaVersion !== 1 || !Array.isArray(document.invites) || !Array.isArray(document.sessions)) throw new TypeError('Invalid invite store.');
  const ids = new Set(), hashes = new Set();
  if (document.invites.length > 1000 || document.sessions.length > MAX_GLOBAL_SESSIONS) throw new TypeError('Invite store exceeds its limits.');
  for (const invite of document.invites) {
    if (Object.keys(invite).some(key => !['id', 'label', 'admin', 'viewer', 'createdAt', 'lastUsedAt', 'revoked', 'tokenHash', 'memberId', 'claimedAccountId', 'claimedAt'].includes(key)) ||
      typeof invite.id !== 'string' || !/^[a-f0-9-]{36}$/.test(invite.id) || ids.has(invite.id) || !HASH.test(invite.tokenHash) || hashes.has(invite.tokenHash) ||
      label(invite.label) !== invite.label || typeof invite.admin !== 'boolean' || !(invite.viewer === undefined || typeof invite.viewer === 'boolean') || (invite.viewer && (invite.admin || invite.memberId != null)) || typeof invite.revoked !== 'boolean' || !(invite.memberId === undefined || invite.memberId === null || (typeof invite.memberId === 'string' && MEMBER.test(invite.memberId))) || !validDate(invite.createdAt) || !(invite.lastUsedAt === null || validDate(invite.lastUsedAt)) ||
      (invite.claimedAccountId !== undefined && (!UUID.test(invite.claimedAccountId) || !validDate(invite.claimedAt) || invite.admin || invite.viewer || !invite.memberId)) || (invite.claimedAt !== undefined && invite.claimedAccountId === undefined)) throw new TypeError('Invalid invite record.');
    ids.add(invite.id); hashes.add(invite.tokenHash);
  }
  const sessionHashes = new Set();
  for (const session of document.sessions) {
    if (Object.keys(session).some(key => !['tokenHash', 'inviteId', 'expiresAt', 'accountId', 'membershipId', 'provider', 'pickerId', 'accountScope'].includes(key)) || !HASH.test(session.tokenHash) || sessionHashes.has(session.tokenHash) ||
      !(session.inviteId === null || ids.has(session.inviteId)) || !validDate(session.expiresAt) ||
      (session.accountScope !== undefined && session.accountScope !== true) ||
      (session.accountScope === true ? !UUID.test(session.accountId) || session.inviteId !== null || session.membershipId !== undefined || session.pickerId !== undefined || !PROVIDERS.has(session.provider) : session.pickerId !== undefined ? !/^p_[0-9a-f]{32}$/.test(session.pickerId) || !UUID.test(session.accountId) || session.inviteId !== null || session.membershipId !== undefined || !PROVIDERS.has(session.provider) : session.accountId !== undefined ? !UUID.test(session.accountId) || session.membershipId !== session.inviteId || !UUID.test(session.membershipId) || !PROVIDERS.has(session.provider) : session.membershipId !== undefined || session.provider !== undefined)) throw new TypeError('Invalid invite session.');
    sessionHashes.add(session.tokenHash);
  }
  return document;
}
export async function atomicWrite(file, document, { onPostPublishSyncError = 'throw' } = {}) {
  const temporary = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(document)}\n`);
    await handle.sync(); await handle.close(); handle = undefined;
    return await publishFile(temporary, file, { onPostPublishSyncError });
  } finally { await handle?.close().catch(() => {}); await rm(temporary, { force: true }).catch(() => {}); }
}

export function parseAdminAccountIds(value) {
  const list = Array.isArray(value) ? value
    : typeof value === 'string' ? value.split(/[\s,]+/).filter(Boolean)
      : value == null ? [] : null;
  if (!list) throw new TypeError('Invalid admin account allowlist.');
  const ids = new Set();
  for (const raw of list) {
    if (typeof raw !== 'string') throw new TypeError('Admin account IDs must be valid UUIDs.');
    const normalized = raw.trim().toLowerCase();
    if (!UUID.test(normalized)) throw new TypeError('Admin account IDs must be valid UUIDs.');
    ids.add(normalized);
  }
  return ids;
}

/** Open under the gameplay store's existing exclusive data-directory lock. */
export async function openInviteStore({ dataDir, masterToken, masterLabel, now = Date.now, accounts, signInMode = 'off', pickerRegistry, adminAccountIds } = {}) {
  if (!['off', 'optional', 'required'].includes(signInMode)) throw new Error('Invalid sign-in mode.');
  const adminAccounts = parseAdminAccountIds(adminAccountIds);
  if (masterLabel === undefined) masterLabel = (await loadGameDefaults()).masterLabel;
  const file = path.join(dataDir, 'invites.json');
  let current;
  try { current = validateInviteStore(JSON.parse(await readFile(file, 'utf8'))); }
  catch (failure) { if (failure.code !== 'ENOENT') throw new Error('Invalid invite store.'); current = { schemaVersion: 1, invites: [], sessions: [] }; }
  let queue = Promise.resolve(), closed = false;
  const uses = new Map();
  function mutate(operation, strict = false) {
    if (closed) return Promise.reject(new Error('Invite store is closed.'));
    const pending = queue.then(() => withStoreWrite(dataDir, async () => {
      const next = structuredClone(current);
      next.sessions = next.sessions.filter(session => Date.parse(session.expiresAt) > now());
      const result = operation(next);
      const publication = await atomicWrite(file, next, { onPostPublishSyncError: strict ? 'throw' : 'warn' }); current = next;
      warnDurability(publication, 'invites');
      return result;
    }));
    queue = pending.catch(() => {});
    return pending;
  }
  function principal(inviteId) {
    if (inviteId === null) return { kind: 'master', label: masterLabel, admin: true, readOnly: false, capabilities: { canWrite: true }, memberId: null, actor: { kind: 'master', label: masterLabel } };
    const invite = current.invites.find(invite => invite.id === inviteId && !invite.revoked && !pickerRegistry?.isAccountDeleted(invite.claimedAccountId));
    return invite ? { kind: 'invite', label: safeText(invite.label), inviteId, admin: invite.admin, readOnly: invite.viewer ?? false, capabilities: { canWrite: !invite.viewer }, memberId: invite.memberId ?? null,
      actor: { kind: 'invite', inviteId, label: safeText(invite.label), ...(invite.memberId ? { memberId: invite.memberId } : {}) } } : null;
  }
  function accountPrincipal(session, request) {
    // Suspension also refuses any session that outlived its revocation.
    if (pickerRegistry?.isAccountDeleted(session.accountId) || pickerRegistry?.loginSuspended?.(session.accountId)) return null;
    if (session.accountScope || session.pickerId) {
      const account = pickerRegistry?.getAccount(session.accountId);
      if (!account?.identities.some(item => item.provider === session.provider)) return null;
      const url = new URL(request?.url ?? '/', 'http://localhost');
      const accountOnly = ['/characters', '/api/characters', '/past-maps', '/api/past-maps', '/api/group-departure', '/api/deletion', '/api/character/delete', '/api/picker/delete', '/api/account/delete'].includes(url.pathname) || url.pathname.startsWith('/auth/') || url.pathname.startsWith('/past-maps/') || url.pathname.startsWith('/api/past-maps/');
      if (accountOnly) return { kind: 'account', accountId: account.id, provider: session.provider, accountScope: true, label: 'Account', admin: false, readOnly: true, memberId: null, capabilities: { canWrite: false } };
      const values = url.searchParams.getAll('character');
      if (request?.headers['x-character-id'] !== undefined) values.push(request.headers['x-character-id']);
      const personal = /^\/characters\/(c_[0-9a-f]{32})$/.exec(url.pathname);
      if (personal) values.push(personal[1]);
      if (request?.registryCharacterId) values.push(request.registryCharacterId);
      if (!request && session.characterId) values.push(session.characterId);
      if (values.some(id => typeof id !== 'string' || !/^c_[0-9a-f]{32}$/.test(id)) || new Set(values).size > 1) throw error(403, 'Conflicting character selections. Open your character menu.');
      const group = /^(?:\/api)?\/pickers\/(p_[0-9a-f]{32})(?:\/|$)/.exec(url.pathname)?.[1];
      const pickerValues = [...url.searchParams.getAll('picker'), ...url.searchParams.getAll('pickerId'), ...(group ? [group] : [])];
      if (request?.registryPickerId) pickerValues.push(request.registryPickerId);
      for (const name of ['x-picker-id', 'x-picker']) if (request?.headers[name] !== undefined) pickerValues.push(request.headers[name]);
      const legacyId = pickerValues.includes('legacy') ? pickerRegistry.listPickers().find(p => p.kind === 'legacy-shared')?.id : null;
      const pickerSelections = pickerValues.map(id => id === 'legacy' ? legacyId : id);
      if (pickerSelections.some(id => typeof id !== 'string' || !/^p_[0-9a-f]{32}$/.test(id)) || new Set(pickerSelections).size > 1) throw error(403, 'Picker access denied.');
      const legacySharedId = adminAccounts.has(account.id) && !values.length && !pickerSelections.length && session.accountScope
        && (['/admin/live-timings', '/admin/live-timings.mjs', '/admin/live-timings.css', '/api/admin/live-timings', '/api/admin/cpu-profiles', '/gallery', '/gallery.mjs', '/gallery.css'].includes(url.pathname) || url.pathname.startsWith('/gallery/') || url.pathname.startsWith('/gallery-'))
        ? pickerRegistry.listPickers().find(p => p.kind === 'legacy-shared' && account.memberships.some(m => m.pickerId === p.id && m.role !== 'viewer'))?.id : undefined;
      const requestedPicker = pickerSelections[0] ?? (!session.accountScope ? session.pickerId : legacySharedId);
      if (!session.accountScope && requestedPicker !== session.pickerId) {
        if (account.memberships.some(m => m.pickerId === requestedPicker)) throw Object.assign(error(403, 'Sign in again to switch groups.'), { code: 'REAUTH_REQUIRED' });
        throw error(403, 'Sign in again to switch groups.');
      }
      const character = pickerRegistry.selectCharacter(account.id, values[0], requestedPicker);
      if (!character) {
        const viewer = account.memberships.find(m => m.pickerId === requestedPicker && m.role === 'viewer');
        if (requestedPicker && !account.memberships.some(m => m.pickerId === requestedPicker)) throw error(403, 'Picker access denied.');
        return { kind: 'account', accountId: account.id, provider: session.provider, accountScope: true, ...(viewer ? { pickerId: viewer.pickerId, role: 'viewer' } : {}), label: 'Account', admin: false, readOnly: true, memberId: null, capabilities: { canWrite: false } };
      }
      const picker = pickerRegistry.getPicker(character.placement.pickerId);
      if (!session.accountScope && picker.id !== session.pickerId) throw Object.assign(error(403, 'Sign in again to switch groups.'), { code: 'REAUTH_REQUIRED' });
      const membership = account.memberships.find(item => item.pickerId === picker.id && item.memberId === character.placement.memberId && item.role !== 'viewer');
      if (!membership || picker.lifecycle !== 'active' || picker.provisioning !== 'ready') return null;
      let legacyInviteId;
      if (picker.kind === 'legacy-shared') {
        const legacy = accounts?.get(account.id);
        legacyInviteId = legacy?.memberships.find(m => m.memberId === membership.memberId && current.invites.some(i => i.id === m.inviteId && !i.revoked && i.claimedAccountId === account.id))?.inviteId;
        if (!legacyInviteId) throw error(403, 'Shared-game access is unavailable. Open your character menu.');
      }
      const readOnly = false, label = character.runescapeName ?? 'Unnamed character';
      const publicAdmin = picker.kind === 'legacy-shared' && adminAccounts.has(account.id);
      return { kind: 'account', accountId: account.id, pickerId: picker.id, provider: session.provider,
        accountScope: session.accountScope, characterId: character.id, memberId: membership.memberId, role: membership.role, label, admin: publicAdmin, ...(publicAdmin ? { publicAdmin: true } : {}), readOnly,
        capabilities: { canWrite: !readOnly }, actor: { kind: 'invite', inviteId: legacyInviteId ?? account.id, memberId: membership.memberId, label } };
    }
    const account = accounts?.get(session.accountId);
    const membership = account?.memberships.find(item => item.id === session.membershipId && item.inviteId === session.inviteId);
    const invite = current.invites.find(item => item.id === session.inviteId && !item.revoked);
    if (!membership || !invite || invite.admin || invite.claimedAccountId !== account.id || membership.memberId !== (invite.memberId ?? null) || membership.role !== (invite.viewer ? 'viewer' : 'player') || !account.identities.some(identity => identity.provider === session.provider)) return null;
    if (pickerRegistry && request && (request.registryCharacterId || request.headers['x-character-id'] || new URL(request.url, 'http://localhost').searchParams.has('character') || /^\/characters\/c_[0-9a-f]{32}(?:$|\?)/.test(request.url))) {
      const selected = accountPrincipal({ accountId: account.id, provider: session.provider, accountScope: true }, request);
      if (selected?.memberId !== membership.memberId || pickerRegistry.getPicker(selected?.pickerId)?.kind !== 'legacy-shared') {
        throw Object.assign(error(403, 'Sign in again to switch characters.'), (selected?.characterId || selected?.pickerId) ? { code: 'REAUTH_REQUIRED' } : {});
      }
      return selected;
    }
    const character = pickerRegistry?.listCharacters(account.id).find(c => c.placement.memberId === membership.memberId && pickerRegistry.getPicker(c.placement.pickerId)?.kind === 'legacy-shared');
    const readOnly = membership.role === 'viewer';
    const publicAdmin = !readOnly && adminAccounts.has(account.id);
    return { ...principal(invite.id), ...(character ? { characterId: character.id } : {}), kind: 'account', admin: publicAdmin, ...(publicAdmin ? { publicAdmin: true } : {}), readOnly, capabilities: { canWrite: !readOnly }, accountId: account.id, membershipId: membership.id, provider: session.provider, account: { id: account.id, providers: account.identities.map(identity => identity.provider) } };
  }
  function cookieToken(request) {
    return (request.headers.cookie ?? '').split(';').map(item => item.trim()).find(item => item.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  }
  function addSession(next, source) {
    const same = next.sessions
      .filter(session => source.accountId ? session.accountId === source.accountId : !session.accountId && session.inviteId === source.inviteId)
      .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
    const remove = new Set(same.slice(0, Math.max(0, same.length - (MAX_SESSIONS_PER_LOGIN - 1))).map(session => session.tokenHash));
    next.sessions = next.sessions.filter(session => !remove.has(session.tokenHash));
    if (next.sessions.length >= MAX_GLOBAL_SESSIONS) throw Object.assign(error(429,
      'The picker is temporarily unable to open your game. Wait a minute, then try again. If it is still busy, contact the game administrator.'), { code: 'SESSION_BUSY', retryAfter: 60 });
    const token = generateToken();
    next.sessions.push({ tokenHash: hash(token), ...source, expiresAt: new Date(now() + SESSION_MS).toISOString() });
    return token;
  }
  function issueInvite(next, invite, context) {
    if (invite?.admin && context.publicRequest) throw error(403, 'Administrator access requires a private connection.');
    if (invite?.claimedAccountId || (signInMode === 'required' && invite && !invite.admin && !invite.viewer)) throw error(403, 'Sign in to use this invitation.');
    if (invite) invite.lastUsedAt = new Date(now()).toISOString();
    return addSession(next, { inviteId: invite?.id ?? null });
  }
  return {
    list() { return current.invites.map(publicInvite); },
    get(id) { const invite = current.invites.find(item => item.id === id && !item.revoked); return invite ? publicInvite(invite) : null; },
    inspectToken(token, context) {
      if (equals(token, masterToken)) {
        if (!context.masterAllowed) throw error(403, 'Administrator access requires a private connection.');
        return null;
      }
      if (!TOKEN.test(token ?? '')) return null;
      const invite = current.invites.find(item => !item.revoked && equals(item.tokenHash, hash(token)));
      if (invite?.admin && context.publicRequest) throw error(403, 'Administrator access requires a private connection.');
      return invite ? publicInvite(invite) : null;
    },
    claim(id, accountId) {
      return mutate(next => {
        const invite = next.invites.find(item => item.id === id && !item.revoked);
        if (!invite) throw error(404, 'Invite not found.');
        if (invite.admin || invite.viewer || !invite.memberId) throw error(403, 'Choose a player invitation.');
        if (!UUID.test(accountId) || !accounts?.get(accountId)) throw error(404, 'Account not found.');
        if (invite.claimedAccountId && invite.claimedAccountId !== accountId) throw error(409, 'This invitation has already been claimed.');
        if (!invite.claimedAccountId) { invite.claimedAccountId = accountId; invite.claimedAt = new Date(now()).toISOString(); }
        next.sessions = next.sessions.filter(session => session.inviteId !== id || session.accountId === accountId);
        return publicInvite(invite);
      });
    },
    issuePickerSession(accountId, pickerId, provider) {
      return mutate(next => {
        const source = { accountId, pickerId, provider, inviteId: null };
        if (!accountPrincipal(source)) throw error(403, pickerRegistry?.loginSuspended?.(accountId) ? LOGIN_SUSPENDED : 'Account access required.');
        return addSession(next, source);
      });
    },
    issueRegistrySession(accountId, provider) {
      return mutate(next => {
        const source = { accountId, provider, inviteId: null, accountScope: true };
        if (!accountPrincipal(source)) throw error(403, pickerRegistry?.loginSuspended?.(accountId) ? LOGIN_SUSPENDED : 'Account access required.');
        return addSession(next, source);
      });
    },
    issueAccountSession(accountId, membershipId, provider) {
      return mutate(next => {
        const membership = accounts?.get(accountId)?.memberships.find(item => item.id === membershipId);
        const source = { accountId, membershipId, provider, inviteId: membership?.inviteId };
        if (!accountPrincipal(source)) throw error(403, pickerRegistry?.loginSuspended?.(accountId) ? LOGIN_SUSPENDED : 'Account access required.');
        const invite = next.invites.find(item => item.id === source.inviteId);
        if (!invite || invite.revoked || invite.claimedAccountId !== accountId) throw error(403, 'Account access required.');
        invite.lastUsedAt = new Date(now()).toISOString();
        return addSession(next, source);
      });
    },
    signOut(request) {
      const token = cookieToken(request);
      if (!TOKEN.test(token ?? '')) return Promise.resolve();
      return mutate(next => { const digest = hash(token); next.sessions = next.sessions.filter(session => !equals(session.tokenHash, digest)); });
    },
    revokeDeletion({ pickerId, accountId, all = false }) { return mutate(next => {
      const revoked = new Set();
      for (const invite of next.invites) if (all || accountId && invite.claimedAccountId === accountId) { invite.revoked = true; revoked.add(invite.id); }
      next.sessions = next.sessions.filter(session => !all && !(pickerId && session.pickerId === pickerId) && !(accountId && session.accountId === accountId) && !revoked.has(session.inviteId));
    }); },
    revokeAccountSessions(accountId) { return mutate(next => { next.sessions = next.sessions.filter(session => session.accountId !== accountId); }); },
    revokeMember(memberId) { return mutate(next => {
      const ids = new Set(); for (const i of next.invites) if (i.memberId === memberId) { i.revoked = true; ids.add(i.id); }
      next.sessions = next.sessions.filter(s => !ids.has(s.inviteId));
    }, true); },
    async touch(identity) {
      if (!['invite', 'account'].includes(identity?.kind)) return Promise.resolve();
      if (identity.kind === 'account' && !identity.accountScope && !identity.pickerId && accountPrincipal(identity)) await accounts.touch(identity.accountId, identity.provider);
      const invite = current.invites.find(invite => invite.id === identity.inviteId && !invite.revoked);
      if (!invite || (invite.lastUsedAt && now() - Date.parse(invite.lastUsedAt) < 60000)) return Promise.resolve();
      if (uses.has(invite.id)) return uses.get(invite.id);
      const pending = mutate(next => {
        const live = next.invites.find(item => item.id === invite.id && !item.revoked);
        if (live) live.lastUsedAt = new Date(now()).toISOString();
      }).finally(() => uses.delete(invite.id));
      uses.set(invite.id, pending);
      return pending;
    },
    create(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['label', 'admin', 'viewer', 'memberId'].includes(key)) || (input.admin !== undefined && typeof input.admin !== 'boolean') || (input.viewer !== undefined && typeof input.viewer !== 'boolean')) throw error(400, 'Use label, optional admin or viewer flags and optional player.');
      if (input.viewer && input.admin) throw error(400, 'View-only links cannot have administrator access.');
      if (input.viewer && input.memberId != null) throw error(400, 'View-only links cannot be assigned to a player.');
      const name = label(safeText(label(input.label))), player = memberId(input.memberId);
      return mutate(next => {
        if (next.invites.length >= 1000) throw error(409, 'The invite limit has been reached.');
        const token = generateToken();
        const invite = { id: randomUUID(), label: name, admin: input.admin ?? false, viewer: input.viewer ?? false, ...(player ? { memberId: player } : {}), createdAt: new Date(now()).toISOString(), lastUsedAt: null, revoked: false, tokenHash: hash(token) };
        next.invites.push(invite);
        return { invite: publicInvite(invite), token };
      });
    },
    /** Which player's map this invite owns (for restoring that map only). */
    setMember(id, value) {
      const player = memberId(value);
      return mutate(next => {
        const invite = next.invites.find(invite => invite.id === id);
        if (!invite) throw error(404, 'Invite not found.');
        if (invite.viewer) throw error(400, 'View-only links cannot be assigned to a player.');
        if (invite.claimedAccountId && player !== invite.memberId) throw error(409, 'A claimed invitation cannot change players.');
        if (player) invite.memberId = player; else delete invite.memberId;
        return publicInvite(invite);
      });
    },
    revoke(id) {
      return mutate(next => {
        const invite = next.invites.find(invite => invite.id === id);
        if (!invite) throw error(404, 'Invite not found.');
        invite.revoked = true;
        next.sessions = next.sessions.filter(session => session.inviteId !== id);
        return publicInvite(invite);
      });
    },
    async join(token, context) {
      // Fixed token syntax prevents oversized input before hashing. Master format is legacy.
      if (!context.masterAllowed && equals(token, masterToken)) throw error(403, 'Administrator access requires a private connection.');
      const master = context.masterAllowed && equals(token, masterToken);
      if (!master && !TOKEN.test(token)) return null;
      return mutate(next => {
        const invite = master ? null : next.invites.find(invite => !invite.revoked && equals(invite.tokenHash, hash(token)));
        if (!master && !invite) throw error(401, 'Access required.');
        return issueInvite(next, invite, context);
      }).catch(failure => { if (failure.status === 401) return null; throw failure; });
    },
    joinById(id, context) {
      return mutate(next => {
        const invite = next.invites.find(item => item.id === id && !item.revoked);
        return invite ? issueInvite(next, invite, context) : null;
      });
    },
    authenticate(request, context) {
      const bearer = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
      const cookie = cookieToken(request);
      if (!context.masterAllowed && (equals(bearer, masterToken) || equals(cookie, masterToken))) throw error(403, 'Administrator access requires a private connection.');
      // Preserve private CLI bearer and existing master cookies, never on Funnel.
      if (context.masterAllowed && (equals(bearer, masterToken) || equals(cookie, masterToken))) return principal(null);
      if (!TOKEN.test(cookie ?? '')) return null;
      const digest = hash(cookie);
      const session = current.sessions.find(session => equals(session.tokenHash, digest) && Date.parse(session.expiresAt) > now());
      if (!session) return null;
      if (session.inviteId === null && !session.pickerId && !session.accountScope && !context.masterAllowed) throw error(403, 'Administrator access requires a private connection.');
      const invite = current.invites.find(item => item.id === session.inviteId);
      if (!session.accountId && invite && (invite.claimedAccountId || (signInMode === 'required' && !invite.admin && !invite.viewer))) return null;
      const identity = session.accountId ? accountPrincipal(session, request) : principal(session.inviteId);
      if (identity?.admin && context.publicRequest && !identity.publicAdmin) throw error(403, 'Administrator access requires a private connection.');
      return identity ? { ...identity, sessionId: session.tokenHash, expiresAt: session.expiresAt } : null;
    },
    active(identity, context) {
      if (!identity || (context.publicRequest && identity.admin && !identity.publicAdmin)) return false;
      if ((identity.expiresAt && Date.parse(identity.expiresAt) <= now()) || (identity.sessionId && !current.sessions.some(session => session.tokenHash === identity.sessionId && Date.parse(session.expiresAt) > now()))) return false;
      if (identity.kind === 'master') return context.masterAllowed;
      if (identity.kind === 'account') return !!accountPrincipal(identity);
      const invite = current.invites.find(item => item.id === identity.inviteId && !item.revoked);
      return !!invite && !invite.claimedAccountId && !(signInMode === 'required' && !invite.admin && !invite.viewer);
    },
    cookie(token, context) { return `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}${context.secure ? '; Secure' : ''}`; },
    async close() { closed = true; await queue; },
  };
}
