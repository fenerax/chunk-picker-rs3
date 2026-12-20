const PROFILE_ENABLED = process.env.RS3_PROFILE === '1';
const profile = PROFILE_ENABLED ? await import('./profile-spans.mjs') : undefined;
import { createPickerAdmission, COLD_OPEN_ADMISSION } from './picker-admission.mjs';
import { setTimeout as admissionDelay } from 'node:timers/promises';
import { createPickerCheckpoint } from './picker-router-checkpoint.mjs';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { JOURNAL_FILE } from './storage/store-journal.mjs';
import { isImportRoute, readBackupRequest, receiveBackupRequest } from './backup-transfer.mjs';
import { reserveImportUser } from './import-jobs.mjs';
import { routedBody, rememberRoutedBody, httpError, json, bodyJSON } from './picker-context-http.mjs';
import { characterMenuPage } from './character-menu.mjs';
import { LOGIN_SUSPENDED } from './storage/login-suspensions.mjs';
import { createGroupInviteService } from './group-invite-service.mjs';
import { createGroupHandoverHandler } from './group-handover-http.mjs';
import { createGroupDepartureService } from './group-departure-service.mjs';
import { createGroupDepartureHandler } from './group-departure-http.mjs';
import { checkBodyWith } from './security/json.mjs';
import { createPickerDeletion } from './picker-router-deletion.mjs';
import { requestContext, checkRequestOrigin } from './security/request.mjs';
import { DEFAULT_MAX_OPEN_CONTEXTS } from './security/picker-limits.mjs';
import { reconcileTombstones, backupDeletionDisclosure } from './storage/tombstones.mjs';
import { handlePrivacyRoute } from './privacy-page.mjs';
import { storeWriteBlocked } from './storage/snapshot.mjs';

const digest = key => createHash('sha256').update(key).digest('hex');
const selectorKeys = new Set(['picker', 'pickerId']);
const retry = () => Object.assign(httpError(503, 'The picker is unavailable. Retry in a moment.'), { retryAfter: 1 });

/** The only residency and HTTP selection boundary. IDs from requests are checks,
 * never inputs to acquisition, registry path lookup or capability registration. */
export function createPickerRouter({ registry, legacy, openContext, publicOrigin, requestContextFor = requestContext,
  pickerLimits, onAdmission, admissionClock, importBodyClock, onImportBodyChunk, coldOpenAdmission, unauthenticated = () => {}, backupRetentionMs, siteNotice, maxOpenContexts = DEFAULT_MAX_OPEN_CONTEXTS, idleCloseMs = 10 * 60 * 1000, maxConcurrentImports = 1 }) {
  if (!Number.isSafeInteger(maxOpenContexts) || maxOpenContexts < 1 || !Number.isSafeInteger(idleCloseMs) || idleCloseMs < 1) throw new TypeError('Invalid picker residency limits.');
  if (!Number.isSafeInteger(maxConcurrentImports) || maxConcurrentImports < 1) throw new TypeError('Invalid picker import limit.');
  const admissionBounds = Object.freeze({ ...COLD_OPEN_ADMISSION, ...coldOpenAdmission });
  for (const key of Object.keys(COLD_OPEN_ADMISSION)) if (!Number.isSafeInteger(admissionBounds[key]) || admissionBounds[key] < 1) throw new TypeError(`Invalid cold admission ${key}.`);
  const entries = new Map(), waiters = new Map(), uncompactedJournals = new Set();
  const admission = pickerLimits && createPickerAdmission({ limits: pickerLimits, onEvent: onAdmission, bounds: admissionBounds, clock: admissionClock });
  // Process-wide budget for owned backup parsers, on top of each context's own
  // single-import guard, so many owners cannot each materialize a large backup
  // at once. Legacy keeps its own guard and is outside this budget.
  let imports = 0;
  // Owned backup bodies are received after authorization but before their
  // context is acquired, so a slow body never pins residency. One receipt per
  // picker; deletion cuts off the deleted picker's receipt.
  const receiving = new Map();
  let queue = Promise.resolve(), closed = false, frozen = false, closing, activeRegistryRequests = 0;
  async function using(id, work) {
    const entry = await acquire(id, pickerLimits?.scope({ accountId: registry.getPicker(id)?.ownerAccountId }, id));
    try { if (closed) throw retry(); return await work(entry.context); }
    finally { entry.active--; if (entries.get(entry.id) === entry) idle(entry); }
  }
  // Ends live clients, in every open picker, whose sessions were revoked.
  const fenceSessions = () => {
    legacy.fenceRevokedSessions();
    for (const entry of entries.values()) if (!entry.closing) entry.context?.fenceRevokedSessions();
  };
  const deletion = createPickerDeletion({ registry, legacy, backupRetentionMs, afterPurge: () => pickerLimits?.forgetDeleted(),
    using,
    fencePicker: id => { const pending = receiving.get(id); if (pending && !pending.complete) pending.destroy(); const entry = entries.get(id); if (entry) { entry.deleting = true; if (!entry.closing) entry.context?.fenceDeletion(); } },
    fenceSessions,
    drainPicker: (id, phase) => drainPicker(id, phase),
  });
  function drainPicker(id, phase) {
      if (phase === 'revoke') {
        const entry = entries.get(id);
        if (!entry) return;
        entry.deleting = true; clearTimeout(entry.timer);
        // An opening owns its directory until the factory and late close drain.
        // It must not race deletion's sidecar revocation or directory removal.
        if (!entry.published) return evict(entry).then(() => entry.revoking);
        if (entry.closing) return;
        return entry.revoking ??= entry.context.revokeDeletion();
      }
      // Reserve the closing entry under the queue, then drain only this picker
      // outside it. Closing entries cannot be selected as capacity victims.
      return serialize(() => {
        const entry = entries.get(id);
        if (entry) { clearTimeout(entry.timer); entry.closing = true; }
        return entry;
      }).then(async entry => { if (entry) await evict(entry); });
  }
  function serialize(operation) {
    const pending = queue.then(operation); queue = pending.catch(() => {}); return pending;
  }
  const checkpoint = createPickerCheckpoint({ serialize, entries, registry, legacy });
  const groupInvites = createGroupInviteService({ registry,
    acquire: async id => {
      const entry = await acquire(id, pickerLimits?.scope({ accountId: registry.getPicker(id)?.ownerAccountId }, id));
      if (closed) { entry.active--; if (entries.get(entry.id) === entry) idle(entry); throw retry(); }
      return entry;
    },
    release(entry) { entry.active--; if (entries.get(entry.id) === entry) idle(entry); },
    point: (name, pickerId) => registry.groupInvitePoint(name, pickerId) });
  const handover = createGroupHandoverHandler({ registry, authenticate: (request, security) => legacy.authenticate(request, security), limits: pickerLimits, using });
  const departures = createGroupDepartureService({ registry: pickerLimits?.provisioningRegistry(registry) ?? registry, point: (name, id) => registry.groupInvitePoint(name, id), using });
  const departureHTTP = createGroupDepartureHandler({ registry, service: departures, authenticate: (request, security) => legacy.authenticate(request, security), backupDisclosure: backupDeletionDisclosure(backupRetentionMs), available: () => maxOpenContexts >= 3 });
  function evict(entry) {
    clearTimeout(entry.timer);
    entry.closing = true;
    return entry.draining ??= (async () => {
      await entry.opening?.catch(() => {});
      await closeContext(entry);
    })();
  }
  async function verifyCompactedJournals() {
    for (const id of [...uncompactedJournals]) {
      const picker = registry.getPicker?.(id);
      if (!picker || picker.lifecycle === 'deleted') { uncompactedJournals.delete(id); continue; }
      const journalPath = path.join(registry.pickerDirectory(id), JOURNAL_FILE);
      try { await stat(journalPath); }
      catch (error) { if (error.code === 'ENOENT') { uncompactedJournals.delete(id); continue; } throw error; }
      throw Object.assign(new Error(`Picker ${id} still has an uncompacted save journal on disk. Reopen and close or freeze it before handover or rollback.`),
        { status: 503, code: 'STORE_JOURNAL_NOT_COMPACTED' });
    }
  }
  async function closeContext(entry) {
    entry.closing = true;
    // Wait for any in-flight sidecar revocation to settle without letting a
    // revocation failure skip context.close() and leak store.lock through shutdown.
    await entry.revoking?.catch(() => {});
    // Keep even a failed close fenced. Only a fully drained context may give up
    // residency/storage ownership. All callers share this one close operation.
    try {
      if (entry.context) await (entry.contextClose ??= entry.context.close());
    } catch (error) {
      if (error?.code === 'STORE_JOURNAL_NOT_COMPACTED' && error?.released === true) {
        uncompactedJournals.add(entry.id);
        if (entries.get(entry.id) === entry) entries.delete(entry.id);
      }
      throw error;
    }
    if (entries.get(entry.id) === entry) entries.delete(entry.id);
  }
  const checkpointBlocked = entry => storeWriteBlocked(registry.pickerDirectory(entry.id));
  const waiting = entry => waiters.get(entry.id)?.size;
  const available = entry => entry?.published && !entry.closing && !entry.deleting;
  function checkOpen(id) {
    if (closed) throw retry();
    if (registry.getPicker(id)?.lifecycle !== 'active') throw httpError(403, 'Picker access denied.');
  }
  function pin(entry, signal) {
    signal?.throwIfAborted(); checkOpen(entry.id);
    if (entries.get(entry.id) !== entry || !available(entry)) return null;
    clearTimeout(entry.timer);
    entries.delete(entry.id); entries.set(entry.id, entry); entry.active++;
    return entry;
  }
  function startOpen(entry) {
    entry.opening = (async () => {
      try {
        // Initialization participates in the directory's snapshot barrier. If a
        // checkpoint arrives during it, release this write before re-entering
        // for publication, so neither publication nor delivery bypasses it.
        await checkpoint.open(entry.id, async () => {
          checkOpen(entry.id);
          if (!entry.closing && !entry.deleting && waiting(entry)) entry.context = await openContext(entry.id);
        });
        if (!entry.context) return entry;
        const published = await checkpoint.open(entry.id, () => serialize(() => {
          if (closed || entry.closing || entry.deleting || !waiting(entry)
            || entries.get(entry.id) !== entry || registry.getPicker(entry.id)?.lifecycle !== 'active') return false;
          entry.published = true; return true;
        }));
        if (!published) {
          if (entry.deleting) { entry.context.fenceDeletion(); entry.revoking ??= entry.context.revokeDeletion(); }
          await closeContext(entry);
        }
      } catch (error) {
        await closeContext(entry); throw error;
      } finally {
        if (!entry.context && entries.get(entry.id) === entry) entries.delete(entry.id);
      }
      // Optional work starts only after the factory's storage barrier is gone.
      // The context tracks preparation so its own close still drains it.
      if (available(entry)) {
        void Promise.resolve().then(() => {
          if (!available(entry)) return;
          entry.context.startBackground?.(); return entry.context.prepare?.();
        }).catch(() => {});
      }
      return entry;
    })();
  }
  function idle(entry) {
    clearTimeout(entry.timer);
    if (closed || !available(entry) || entries.get(entry.id) !== entry || entry.active || waiting(entry) || entry.streams.size) return;
    entry.timer = setTimeout(() => {
      void serialize(() => {
        if (closed || !available(entry) || entries.get(entry.id) !== entry || entry.active || waiting(entry) || entry.streams.size) return;
        // A checkpoint holds this directory: closing now would hold the queue behind the copy.
        if (checkpointBlocked(entry)) return idle(entry);
        entry.closing = true; return entry;
      }).then(victim => victim && evict(victim)).catch(() => {});
    }, idleCloseMs);
    entry.timer.unref();
  }
  async function acquire(id, owner, signal) {
    // Warm acquisition has no await between checking closing/active and pinning
    // the entry. That is atomic with victim selection on the event loop, so an
    // unrelated cold factory must not hold it behind the residency queue. The
    // per-directory checkpoint barrier still applies; recheck after that wait.
    if (available(entries.get(id))) {
      const entry = await checkpoint.open(id, () => {
        const warm = entries.get(id);
        signal?.throwIfAborted(); checkOpen(id);
        return warm && pin(warm, signal);
      });
      if (entry) return entry;
    }
    const waiter = {}, group = waiters.get(id) ?? new Set();
    group.add(waiter); waiters.set(id, group);
    const detach = () => {
      if (!group.delete(waiter)) return;
      if (group.size) return;
      if (waiters.get(id) === group) waiters.delete(id);
      const entry = entries.get(id);
      if (!entry || entry.active) return;
      // Publication already made this a resident (usable, or already owned by
      // its own eviction/deletion drain). Only unpublished openings are evicted
      // when their last waiter detaches.
      if (entry.published) { if (available(entry)) idle(entry); return; }
      // Once abandoned, fence the generation until its late factory and close
      // finish; a retry cannot attach to a context already being torn down.
      return evict(entry);
    };
    const open = async admittedSignal => {
      const workSignal = admittedSignal ?? signal;
      for (let retries = 0; ; retries++) {
        workSignal?.throwIfAborted();
        const selected = await serialize(() => {
          workSignal?.throwIfAborted(); checkOpen(id);
          let entry = entries.get(id);
          if (entry?.closing || entry?.deleting) return {};
          if (!entry) {
            if (maxOpenContexts === 1) throw retry();
            if (entries.size >= maxOpenContexts - 1) {
              // Map order is least recently acquired first (pin re-inserts). Prefer a
              // group nobody is watching: evicting one with open event streams ends
              // them and cancels its calculator work. Fall back to the least recently
              // used streaming group only when every evictable group has streams.
              // A response that already ended, or whose connection already dropped,
              // is not watched, even before its close event removes it from the set.
              const evictable = candidate => available(candidate) && !candidate.active && !waiting(candidate) && !checkpointBlocked(candidate);
              // A reset destroys the socket and a graceful client close ends its
              // writable side; both happen before the response reports anything.
              const live = response => !response.writableEnded && !response.destroyed
                && response.socket?.destroyed !== true && response.socket?.writableEnded !== true;
              const watched = candidate => [...candidate.streams].some(live);
              const resident = [...entries.values()];
              const victim = resident.find(candidate => !watched(candidate) && evictable(candidate)) ?? resident.find(evictable);
              if (victim) { victim.closing = true; return { victim }; }
              return {};
            }
            entry = { id, active: 0, streams: new Set(), published: false };
            entries.set(id, entry);
            startOpen(entry);
          }
          return { entry };
        });
        if (selected.victim) {
          try { await evict(selected.victim); }
          catch (error) { if (!(error?.code === 'STORE_JOURNAL_NOT_COMPACTED' && error?.released === true)) throw error; }
          workSignal?.throwIfAborted(); continue;
        }
        if (selected.entry) {
          const entry = await selected.entry.opening;
          if (entry.closing) await evict(entry);
          workSignal?.throwIfAborted(); checkOpen(id);
          if (available(entry)) return entry;
        }
        if (!admission || retries >= admissionBounds.maxRetries) throw retry();
        await admissionDelay(admissionBounds.retryMs, undefined, { signal: workSignal });
      }
    };
    const work = PROFILE_ENABLED ? profile.bind(signal => profile.span('context.open', () => open(signal))) : open;
    const finish = (entry, waiterSignal, accept) => checkpoint.open(id, () => {
      const pinned = pin(entry, waiterSignal);
      if (!pinned) throw retry();
      return accept ? accept(pinned) : pinned;
    });
    const disconnected = () => { void detach()?.catch(() => {}); };
    if (!admission) signal?.addEventListener('abort', disconnected, { once: true });
    try {
      return await (admission ? admission.run(owner, work, signal, { onCancel: detach, sharedKey: id, finish }) : finish(await work(signal), signal));
    } finally {
      signal?.removeEventListener('abort', disconnected);
      // Successful pins belong to handle() now. Failed/cancelled acquisition
      // can leave a drain running; admission tracks factory and pin lifetimes.
      void detach()?.catch(() => {});
    }
  }
  function authenticate(request, security, pickerId) {
    const identity = legacy.authenticate(request, security);
    // Auth endpoints live on legacy so OAuth pending state and session issuance
    // have one owner, including explicit provider linking and sign-out.
    const auth = pickerId === 'legacy' && (request.url ?? '').startsWith('/auth/');
    const physical = registry.getPicker(identity?.pickerId)?.kind === 'legacy-shared' ? 'legacy' : identity?.pickerId ?? 'legacy';
    if (identity && !auth && physical !== pickerId) throw httpError(403, 'Picker access denied.');
    return identity;
  }
  async function contextFor(request, security, bindBody, receiveBackup, signal) {
    let identity, legacyCredential;
    try { identity = legacy.authenticate(request, security); } catch (error) {
      let page;
      try { page = decodeURIComponent(new URL(request.url, 'http://localhost').pathname); } catch { throw error; }
      if (error.status === 403 && error.message === 'Administrator access requires a private connection.' && security.publicRequest && !request.headers.authorization && !page.startsWith('/api/') && ['GET', 'HEAD'].includes(request.method)) return { context: legacy };
      throw error;
    }
    if (request.headers.authorization && request.headers.cookie) {
      const cookieIdentity = legacy.authenticate({ headers: { ...request.headers, authorization: undefined } }, security);
      if (cookieIdentity && identity && (cookieIdentity.pickerId ?? 'legacy') !== (identity.pickerId ?? 'legacy')) throw httpError(403, 'Conflicting credentials.');
    }
    const key = /^Bearer (gpk_[A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
    const capability = key ? registry.resolveCapability('plugin-key', digest(key)) : null;
    if (key && !capability) {
      try { legacyCredential = legacy.authenticatePlugin(request); }
      catch (error) { unauthenticated(security.rateKey); throw error; }
    }
    // Preserve legacy rejection without consuming unauthenticated uploads.
    if (!identity && !key) { bindBody?.({ accountId: `client:${security.rateKey}`, pickerId: 'legacy' }); return { context: legacy }; }
    if (['GET', 'HEAD'].includes(request.method) && (Number(request.headers['content-length']) > 0 || request.headers['transfer-encoding'])) throw httpError(400, 'Reads take no request body.');
    const keyPicker = capability?.pickerId ?? 'legacy';
    if (key && identity && keyPicker !== (identity.pickerId ?? 'legacy')) throw httpError(403, 'Conflicting credentials.');
    const pickerId = key ? keyPicker : registry.getPicker(identity?.pickerId)?.kind === 'legacy-shared' ? 'legacy' : identity?.pickerId ?? 'legacy';
    const url = new URL(request.url, 'http://localhost');
    const selectors = [...url.searchParams].filter(([name]) => selectorKeys.has(name)).map(([, value]) => value);
    for (const name of ['x-picker-id', 'x-picker']) if (request.headers[name] !== undefined) selectors.push(request.headers[name]);
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { throw httpError(400, 'Invalid URL.'); }
    const pathScope = /^(?:\/api)?\/pickers\/([^/]+)(\/.*|$)/.exec(pathname);
    if (identity?.accountScope && !identity.characterId && !identity.pickerId && pathname.startsWith('/api/') && pathname !== '/api/session') throw httpError(409, 'Select a character from your character menu before opening gameplay.');
    if (identity?.accountScope && !identity.characterId && !identity.pickerId && request.method === 'GET' && (pathname === '/' || pathScope && (!pathScope[2] || pathScope[2] === '/'))) return { redirect: '/characters' };
    if (pathScope) selectors.push(pathScope[1] === identity?.pickerId ? pickerId : pathScope[1]);
    if (identity?.characterId && !pathname.startsWith('/auth/') && !pathname.startsWith('/join/')) request.registryCharacterId = identity.characterId;
    const checkSelectors = () => {
      if (selectors.some(value => typeof value !== 'string' || value !== pickerId && !(pickerId === 'legacy' && value === identity?.pickerId))) throw httpError(403, 'Picker access denied.');
    };
    checkSelectors();
    if (identity?.accountScope && identity.role !== 'viewer' && request.method === 'GET' && (pathname === '/' || pathScope && (!pathScope[2] || pathScope[2] === '/')) && !url.searchParams.has('character')) {
      if (!identity.characterId) return { redirect: '/characters' };
      for (const name of selectorKeys) url.searchParams.delete(name);
      url.searchParams.set('character', identity.characterId);
      return { redirect: `/pickers/${identity.pickerId}/${url.search}` };
    }
    const checkBody = body => {
      const pending = [body];
      while (pending.length) {
        const value = pending.pop();
        if (!value || typeof value !== 'object') continue;
        for (const [name, item] of Object.entries(value)) {
          if (selectorKeys.has(name)) selectors.push(item);
          else if (item && typeof item === 'object') pending.push(item);
        }
      }
      checkSelectors();
      for (const name of selectorKeys) delete body[name];
      const characterSelectors = [];
      const visit = value => { if (value && typeof value === 'object') for (const [name, item] of Object.entries(value)) { if (name === 'characterId') characterSelectors.push(item); else if (item && typeof item === 'object') visit(item); } };
      visit(body);
      // Admission explicitly selects a source character using account authority.
      // The invite service validates that choice; it is not a gameplay selector.
      if (!pathname.startsWith('/auth/group-invite/') && characterSelectors.some(id => id !== identity?.characterId)) throw httpError(403, 'Conflicting character selection.');
    };
    const route = pathScope ? (pathname.startsWith('/api/') ? '/api' : '') + (pathScope[2] || '/') : pathname;
    const backup = isImportRoute(route) && request.method === 'POST';
    // Legacy backup admission and parsing stay entirely in its handler.
    // Owned backups acquire the context's import guard before any parser runs.
    // JSON selectors are checked when the handler reads its body, after its own
    // route, role, origin and size admission. The router never buffers JSON.
    if (!backup) checkBodyWith(request, checkBody);
    checkSelectors();
    const current = legacy.authenticate(request, security);
    if (identity && (!current || current.accountId !== identity.accountId || current.sessionId !== identity.sessionId || current.kind !== identity.kind)) throw httpError(401, 'Access required.');
    if (identity?.pickerId && pathname === '/auth/claim') throw httpError(403, 'Picker access denied.');
    if (capability) {
      const picker = registry.getPicker(capability.pickerId);
      const member = registry.getAccount(capability.accountId)?.memberships.find(m => m.pickerId === capability.pickerId && m.memberId === capability.memberId);
      if (picker?.lifecycle !== 'active' || picker.provisioning !== 'ready' || !member || member.role === 'viewer') throw httpError(403, 'Picker access denied.');
    }
    if (identity?.pickerId) {
      const picker = registry.getPicker(identity.pickerId);
      if (picker?.lifecycle !== 'active' || picker.provisioning !== 'ready') throw httpError(403, 'Picker access denied.');
    }
    if (pathScope) url.pathname = (pathname.startsWith('/api/') ? '/api' : '') + (pathScope[2] || '/');
    for (const name of selectorKeys) url.searchParams.delete(name);
    url.searchParams.delete('character');
    // Keep the authorized group when context authentication runs again after
    // stripping URL selectors, including viewers without an acting character.
    if (identity?.pickerId) request.registryPickerId = identity.pickerId;
    request.url = url.pathname + url.search;
    // Pending OAuth callbacks and sign-out always use the one session issuer.
    bindBody?.(legacyCredential ? pickerLimits.pluginScope(request, pickerId, legacyCredential.player) : pickerLimits.scope(capability ?? identity, pickerId));
    if (pathname.startsWith('/auth/') || pathname.startsWith('/join/')) return { context: legacy };
    if (['/api/picker/delete', '/api/account/delete'].includes(route)) return { deletion: route, identity, security };
    if (pickerId === 'legacy') return { context: legacy, legacyBackup: backup, checkBody };
    if (!identity && !capability) throw httpError(401, 'Access required.');
    if (backup) await receiveBackup(pickerId, identity);
    const entry = await acquire(pickerId, pickerLimits?.scope(capability ?? identity, pickerId), signal);
    return { context: entry.context, entry, backup, checkBody };
  }
  return {
    groupInvites,
    departures,
    deletion,
    checkpoint,
    getResidencyLimits: () => ({ maxOpenContexts, idleCloseMs,
      coldStartsPerAccount: pickerLimits?.config.coldStartsPerAccount, coldStartsGlobal: pickerLimits?.config.coldStartsGlobal,
      coldAdmission: { maxPending: admissionBounds.maxPending, perAccount: admissionBounds.perAccount, deadlineMs: admissionBounds.deadlineMs } }),
    async reclaimIdentity(code, provider, subject) {
      const { source } = registry.checkRelink(code, provider, subject);
      let entry;
      const commit = () => registry.claimIdentity(code, provider, subject, { emptyAccountId: source?.id ?? null,
        onCommit: id => { const target = id && entries.get(id); if (target) { target.deleting = true; if (!target.closing) target.context?.fenceDeletion(); } legacy.fenceRevokedSessions(); } });
      let account;
      try {
        if (source) {
          const picker = registry.getPicker(source.defaultPickerId);
          if (!picker || picker.kind !== 'default') throw httpError(409, 'This sign-in already has gameplay or memberships.');
          entry = await acquire(picker.id, pickerLimits?.scope(source, picker.id));
          if (closed) throw retry();
          account = await entry.context.withEmptyDefault(commit);
        } else account = await commit();
      } finally { if (entry) { entry.active--; if (entries.get(entry.id) === entry) idle(entry); } }
      await reconcileTombstones({ registry, revokeSessions: scope => legacy.revokeDeletionSessions(scope),
        revokeAccount: id => legacy.revokeDeletedAccount(id), drainPicker });
      pickerLimits?.forgetDeleted();
      return account;
    },
    authenticate,
    fenceRevokedSessions: fenceSessions,
    authenticateKey(request, pickerId, memberId) {
      const key = /^Bearer (gpk_[A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
      const capability = key && registry.resolveCapability('plugin-key', digest(key));
      const picker = capability && registry.getPicker(capability.pickerId);
      const membership = capability && registry.getAccount(capability.accountId)?.memberships.find(m => m.pickerId === pickerId && m.memberId === memberId && m.role !== 'viewer');
      // Keys are kept while suspended, so unsuspending restores reporting.
      if (capability && registry.loginSuspended(capability.accountId)) throw httpError(403, LOGIN_SUSPENDED);
      if (!capability || registry.pickerAdmissionPending(pickerId) || capability.pickerId !== pickerId || capability.memberId !== memberId || !membership
        || picker.lifecycle !== 'active' || picker.provisioning !== 'ready') throw httpError(401, 'A game plugin key is required.');
    },
    async indexKey(identity, key, memberId) {
      if (!identity.pickerId) return;
      await registry.setCapability({ kind: 'plugin-key', hash: digest(key), pickerId: identity.pickerId, accountId: identity.accountId, memberId });
    },
    async removeKey(identity, hash, memberId) {
      if (!identity.pickerId) return;
      const capability = registry.resolveCapability('plugin-key', hash);
      if (capability && (capability.pickerId !== identity.pickerId || capability.accountId !== identity.accountId || capability.memberId !== memberId)) throw httpError(403, 'Picker access denied.');
      await registry.revokeCapability('plugin-key', hash);
    },
    async handle(request, response, listener) {
      let entry, releaseImport, releaseCheckpoint, bindBody, upload, receivingId, releaseImportUser;
      const controller = new AbortController();
      const disconnected = () => { if (!response.writableEnded) controller.abort(); };
      request.once('aborted', disconnected); response.once('close', disconnected);
      if (request.aborted || response.destroyed) controller.abort();
      try {
        if (closed || frozen) throw retry();
        releaseCheckpoint = await checkpoint.enter();
        if (closed || frozen) throw retry();
        const options = { ...listener, publicOrigin };
        const security = listener.ingressRole === 'public' ? requestContext(request, options) : requestContextFor(request, options);
        bindBody = pickerLimits?.body(request);
        const target = new URL(request.url, 'http://localhost');
        if (['GET', 'HEAD'].includes(request.method) && (target.pathname === '/favicon.ico' || target.pathname === '/favicon.svg')) {
          if (target.pathname === '/favicon.ico') {
            response.writeHead(204, { 'Cache-Control': 'public, max-age=86400' });
            response.end(); return;
          }
          const bytes = await readFile(new URL('./web/favicon.svg', import.meta.url));
          response.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
          response.end(request.method === 'HEAD' ? undefined : bytes); return;
        }
        // The data notice needs no session or picker context in any sign-in mode.
        if (handlePrivacyRoute(request, response, target.pathname, siteNotice, { secure: security.secure })) return;
        const registryOnly = ['/api/deletion', '/api/character/delete', '/api/picker/delete', '/api/account/delete', '/api/group-departure', '/past-maps', '/api/past-maps', '/past-maps.mjs', '/past-maps.css', '/api/group-handover', '/api/group-invites', '/characters', '/api/characters'].includes(target.pathname)
          || target.pathname.startsWith('/past-maps/') || target.pathname.startsWith('/api/past-maps/') || /^\/characters\/[^/]+$/.test(target.pathname);
        if (registryOnly) {
          activeRegistryRequests++;
          try {
            if (['/api/deletion', '/api/character/delete', '/api/picker/delete', '/api/account/delete'].includes(target.pathname)) { await deletion.handle(request, response, security, bindBody); return; }
            if (target.pathname === '/api/group-departure' || ['/past-maps', '/api/past-maps', '/past-maps.mjs', '/past-maps.css'].includes(target.pathname) || target.pathname.startsWith('/past-maps/') || target.pathname.startsWith('/api/past-maps/')) { await departureHTTP(request, response, security, bindBody); return; }
            if (target.pathname === '/api/group-handover') { await handover(request, response, security, bindBody); return; }
            if (target.pathname === '/api/group-invites') {
              const identity = legacy.authenticate(request, security);
              if (identity?.kind !== 'account' || !identity.characterId || registry.getPicker(identity.pickerId)?.ownerCharacterId !== identity.characterId) throw httpError(403, 'Select the group owner character to manage invitations.');
              bindBody?.({ accountId: identity.accountId, pickerId: identity.pickerId });
              if (request.method === 'GET') { await registry.cleanGroupInvites(); await json(request, response, 200, { invites: registry.listGroupInvites(identity.accountId, identity.pickerId) }); return; }
              if (request.method !== 'POST') throw httpError(405, 'Use GET or POST.');
              checkRequestOrigin(request, security);
              if (!publicOrigin || new URL(publicOrigin).protocol !== 'https:') throw httpError(409, 'Player invitations require a configured HTTPS public origin.');
              const body = await bodyJSON(request, 4096);
              if (Object.keys(body).some(k => !['revokeId', 'replaceId'].includes(k)) || body.revokeId && body.replaceId) throw httpError(400, 'Invalid invitation request.');
              if (body.revokeId) { await json(request, response, 200, await registry.revokeGroupInvite(identity.accountId, identity.pickerId, body.revokeId, identity.characterId)); return; }
              pickerLimits?.invitation(identity, identity.pickerId);
              const result = await registry.createGroupInvite(identity.accountId, identity.pickerId, body.replaceId, identity.characterId);
              const { secret, ...meta } = result;
              await json(request, response, 200, { ...meta, link: `${publicOrigin}/join/${secret}` }); return;
            }
            if (target.pathname === '/characters' || /^\/characters\/[^/]+$/.test(target.pathname) || target.pathname === '/api/characters') {
              const identity = legacy.authenticate(request, security);
              if (identity?.kind !== 'account') {
                if (request.method === 'GET' && target.pathname.startsWith('/characters')) {
                  response.writeHead(303, { Location: `/auth/signin?returnTo=${encodeURIComponent(target.pathname + target.search)}`, 'Cache-Control': 'private, no-store' }); response.end(); return;
                }
                throw httpError(401, 'Sign in to open your characters.');
              }
              bindBody?.({ accountId: identity.accountId, pickerId: identity.pickerId ?? 'legacy' });
              if (target.pathname === '/api/characters') {
                if (request.method === 'GET') {
                  const viewerMemberships = registry.getAccount(identity.accountId).memberships.filter(m => m.role === 'viewer').map(m => {
                    const picker = registry.getPicker(m.pickerId);
                    return { pickerId: m.pickerId, groupLabel: picker?.kind === 'legacy-shared' ? 'Shared game' : 'Group game',
                      playerCount: picker?.seats.length ?? 0, available: picker?.lifecycle === 'active' && picker.provisioning === 'ready', href: `/pickers/${m.pickerId}/` };
                  });
                  await json(request, response, 200, { accountId: identity.accountId, characters: registry.listCharacters(identity.accountId), viewerMemberships }); return;
                }
                if (request.method !== 'POST') throw httpError(405, 'Use GET or POST.');
                checkRequestOrigin(request, security);
                const body = await bodyJSON(request, 4096);
                if (Object.keys(body).some(name => !['requestId', 'runescapeName', 'acknowledgeDuplicate'].includes(name)) || body.acknowledgeDuplicate !== undefined && typeof body.acknowledgeDuplicate !== 'boolean') throw httpError(400, 'Invalid character creation request.');
                const result = await pickerLimits.provisioningRegistry(registry).addCharacter(identity.accountId, body);
                await json(request, response, 200, { character: { ...result.character, href: `/characters/${result.character.id}` } }); return;
              }
              if (request.method !== 'GET') throw httpError(405, 'Use GET.');
              if (target.pathname === '/characters') {
                response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' }); response.end(characterMenuPage()); return;
              }
              const character = registry.selectCharacter(identity.accountId, target.pathname.slice('/characters/'.length));
              await registry.rememberCharacter(identity.accountId, character.id);
              response.writeHead(303, { Location: `/pickers/${character.placement.pickerId}/?character=${character.id}`, 'Cache-Control': 'private, no-store' }); response.end(); return;
            }
          } finally { activeRegistryRequests--; }
        }
        // Mirrors the context's admitImport checks that need no context, so no
        // body is buffered for a request admitImport would refuse.
        const receiveBackup = async (pickerId, identity) => {
          if (!identity) throw httpError(401, 'Access required.');
          if (identity.pickerId !== pickerId || identity.role !== 'owner' || identity.readOnly) throw httpError(403, 'Picker owner access required.');
          checkRequestOrigin(request, security);
          if (receiving.has(pickerId)) throw httpError(503, 'Another backup is being checked or imported. Wait for it to finish, then try again.');
          releaseImportUser = reserveImportUser(identity.accountId ?? identity.id ?? identity.sessionId ?? security.rateKey);
          receiving.set(pickerId, request); receivingId = pickerId;
          bindBody?.importing();
          upload = await receiveBackupRequest(request, { idleTimeoutMs: pickerLimits.config.importBodyIdleMs,
            totalTimeoutMs: pickerLimits.config.importBodyTotalMs, clock: importBodyClock, onChunk: onImportBodyChunk });
        };
        const selected = await contextFor(request, security, bindBody, receiveBackup, controller.signal); entry = selected.entry;
        // Keep the received pin for finally even if shutdown won the handoff.
        if (closed) throw retry();
        if (selected.redirect) { response.writeHead(303, { Location: selected.redirect, 'Cache-Control': 'private, no-store' }); response.end(); return; }
        controller.signal.throwIfAborted();
        // Match the route exactly as the sign-in handler decodes it, after any
        // /pickers/<id> prefix is rewritten away.
        let signInRoute; try { signInRoute = decodeURIComponent((request.url ?? '/').split('?')[0]); } catch {}
        if (request.method === 'GET' && /^\/auth\/(?:link\/)?(?:discord|google)$/.test(signInRoute ?? '')) pickerLimits?.registration(security.rateKey);
        if (selected.deletion) { await deletion.handle(request, response, selected.security, bindBody); return; }
        if (selected.legacyBackup) selected.context.checkImportBody(request, selected.checkBody);
        if (selected.backup) {
          releaseImport = selected.context.admitImport(request, security);
          if (imports >= maxConcurrentImports) throw Object.assign(httpError(503, 'Another backup is being checked. Wait a moment, then try again.'), { retryAfter: 5 });
          imports++;
          const releaseOwn = releaseImport; let counted = true;
          releaseImport = () => { if (counted) { counted = false; imports--; } releaseOwn(); };
          const imported = await readBackupRequest(upload, { defer: true });
          selected.checkBody(imported.body);
          rememberRoutedBody(request, imported.body, 0); routedBody(request).imported = imported;
        }
        await selected.context.handle(request, response, listener);
        if (entry && !response.writableEnded && !response.destroyed) {
          entry.streams.add(response);
          response.once('close', () => { entry.streams.delete(response); idle(entry); });
        }
      } catch (error) {
        if (!response.headersSent && !response.destroyed) {
          if (!request.complete) response.setHeader('Connection', 'close');
          if (error.retryAfter) response.setHeader('Retry-After', error.retryAfter);
          const badInput = error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError;
          const parsedUrl = new URL(request.url, 'http://localhost');
          const pathname = parsedUrl.pathname;
          const isPageNavigation = /^\/characters\/[^/]+\/?$/.test(pathname) || /^\/pickers\/[^/]+\/?$/.test(pathname);
          if (error.status === 403 && error.code === 'REAUTH_REQUIRED' && ['GET', 'HEAD'].includes(request.method) && isPageNavigation) {
            response.writeHead(303, { Location: `/auth/signin?reason=switch&returnTo=${encodeURIComponent(pathname + parsedUrl.search)}`, 'Cache-Control': 'private, no-store' });
            response.end(); return;
          }
          if ([403, 410].includes(error.status) && ['GET', 'HEAD'].includes(request.method) && isPageNavigation) {
            const text = pathname.startsWith('/characters/') ? 'This character was deleted, moved, or is unavailable to this login.' : 'You are no longer a member of this group, or the group was deleted.';
            response.writeHead(error.status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' }); response.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Map unavailable</title><main><h1>Map unavailable</h1><p>${text}</p><a href="/characters">Open your character menu</a></main></html>`); return;
          }
          await json(request, response, error.status ?? (badInput ? 400 : 503), { message: error.status ? error.message : badInput ? 'Invalid request.' : 'The picker is unavailable. Retry in a moment.', ...(['DUPLICATE_CHARACTER_NAME', 'LOGIN_STORAGE_BUDGET_EXCEEDED'].includes(error.code) ? { code: error.code } : {}) });
        }
      } finally { request.off('aborted', disconnected); response.off('close', disconnected); if (receiving.get(receivingId) === request) receiving.delete(receivingId); bindBody?.release(); releaseCheckpoint?.(); releaseImport?.(); releaseImportUser?.(); if (entry) { entry.active--; if (entries.get(entry.id) === entry) idle(entry); } }
    },
    async freeze(options = {}) {
      if (closed) throw new Error('A closed picker router cannot freeze.');
      const requireIdle = options?.requireIdle === true;
      if (checkpoint.counts().checkpoint || activeRegistryRequests > 0 || receiving.size > 0 || waiters.size > 0
        || (requireIdle && [...entries.values()].some(entry => entry.active > (entry.context?.optionalCommandReplies?.() ?? 0)))) {
        throw Object.assign(new Error('A picker operation is still running. Please try again in a moment.'), { status: 503, code: 'LIVE_SWAP_BUSY' });
      }
      frozen = true;
      const frozenEntries = [];
      try {
        // Freeze every resident owned picker through its live-swap admission
        // barrier BEFORE eviction so admitted ordinary commands drain cleanly
        // and excluded/slow work refuses safely without aborting in-flight writes.
        for (const entry of [...entries.values()]) {
          if (entry.opening) await entry.opening.catch(() => {});
          if (entry.context && !entry.closing && !entry.deleting) {
            await entry.context.freeze(options);
            frozenEntries.push(entry);
          }
        }
      } catch (error) {
        frozen = false;
        // Evict only entries that already froze cleanly so their next request
        // lazy-reopens writable; leave the busy entry untouched and serving.
        if (frozenEntries.length) {
          const toEvict = await serialize(() => frozenEntries.filter(e => entries.get(e.id) === e && !e.closing).map(e => { e.closing = true; return e; }));
          await Promise.all(toEvict.map(evict));
        }
        throw error;
      }
      try {
        for (const entry of entries.values()) {
          clearTimeout(entry.timer);
          for (const stream of entry.streams) stream.end();
          entry.streams.clear();
        }
        const reserved = await serialize(() => [...entries.values()].map(entry => { entry.closing = true; return entry; }));
        const settled = await Promise.allSettled(reserved.map(evict));
        const rejected = settled.find(row => row.status === 'rejected');
        if (rejected) throw rejected.reason;
        await verifyCompactedJournals();
      } catch (error) {
        if (['LIVE_SWAP_BUSY', 'LIVE_SWAP_DRAIN_TIMEOUT', 'STORE_JOURNAL_NOT_COMPACTED'].includes(error?.code)) {
          frozen = false;
        }
        throw error;
      }
    },
    unfreeze() {
      if (!closed) frozen = false;
    },
    close() {
      if (closing) return closing;
      closed = true;
      for (const entry of entries.values()) clearTimeout(entry.timer);
      closing = Promise.all([admission?.close(), deletion.drain(), groupInvites.close(), departures.close()])
        .then(() => serialize(() => [...entries.values()].map(entry => { entry.closing = true; return entry; })))
        .then(async reserved => {
          const settled = await Promise.allSettled(reserved.map(evict));
          const rejected = settled.find(row => row.status === 'rejected');
          if (rejected) throw rejected.reason;
          await verifyCompactedJournals();
        });
      return closing;
    },
  };
}
