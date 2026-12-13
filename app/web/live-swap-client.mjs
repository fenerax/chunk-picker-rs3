import { pickerStoragePrefix } from './screen-save-status.mjs';
import { canSaveAddress, browserUUID, insecureAddressMessage } from './save-address.mjs';
import { acquireHttpSession } from './http-session-lock.mjs';

// The session watermark and its one pending command are replaced together. Never
// acknowledge a server receipt until the browser has durably recorded its answer.
export const commandOutboxKey = 'picker.commandOutbox.v2';
const legacyOutboxKey = 'picker.commandOutbox.v1';
const pendingError = message => Object.assign(new Error(message), { pendingCommand: true });
const secureConnectionMessage = 'Saving needs a secure connection and a supported browser. Open the picker over HTTPS or a trusted localhost address with a current browser, then check History before trying again.';
function requireSecureConnection() {
  if (!canSaveAddress()) throw Object.assign(pendingError(insecureAddressMessage), { insecureConnection: true });
}
function sessionStorage() { try { return globalThis.sessionStorage; } catch { return null; } }
function sessionUUID() {
  requireSecureConnection();
  try { return browserUUID(); } catch { throw pendingError(secureConnectionMessage); }
}
async function acquireBrowserSession(clientId) {
  requireSecureConnection();
  if (!globalThis.navigator?.locks?.request) {
    if (globalThis.isSecureContext === false && canSaveAddress() && globalThis.indexedDB) {
      try { return await acquireHttpSession(clientId); } catch { throw pendingError('Saving session ownership is unavailable. Restore browser storage, then check History before trying again.'); }
    }
    throw pendingError(secureConnectionMessage);
  }
  return new Promise((resolve, reject) => {
    globalThis.navigator.locks.request(`picker.command-session.v2.${clientId}`, { ifAvailable: true }, lock => {
      if (!lock) { resolve(null); return; }
      let release;
      const held = new Promise(done => { release = done; });
      resolve(release);
      return held;
    }).catch(reject);
  });
}
const integer = value => Number.isSafeInteger(value) && value >= 0;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validSession = value => value && integer(value.slot) && value.slot < 32 && integer(value.generation) && value.generation > 0 && integer(value.sequence)
  && (value.scope === undefined || uuidPattern.test(value.scope));
const idFor = (session, sequence) => session.scope ? `v3.${session.scope}.${session.slot}.${session.generation}.${sequence}` : `v2.${session.slot}.${session.generation}.${sequence}`;
function validReceipt(receipt, requestId) {
  return receipt && receipt.requestId === requestId && integer(receipt.revision) && receipt.revision > 0
    && receipt.outcome && typeof receipt.outcome.type === 'string' && receipt.outcome.type.length <= 80
    && receipt.outcome.revision === receipt.revision
    && (receipt.outcome.rolled === undefined || (Array.isArray(receipt.outcome.rolled) && receipt.outcome.rolled.every(id => typeof id === 'string')))
    && new TextEncoder().encode(JSON.stringify(receipt)).byteLength <= 2048;
}

export function createLiveSwapCommandClient({ storage = sessionStorage(), fetch = (...args) => globalThis.fetch(...args),
  pickerId, uuid = sessionUUID, sleep = delay => new Promise(resolve => setTimeout(resolve, delay)),
  timeoutMs = 15000, onRetry = () => {}, acquireSession = acquireBrowserSession, ackDelayMs = 5000,
  maxAttempts = 12, maxRetryMs = 120000, now = () => Date.now() } = {}) {
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || !Number.isFinite(maxRetryMs) || maxRetryMs <= 0
    || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('Positive save retry limits are required.');
  const outboxKey = pickerId ? pickerStoragePrefix(pickerId) + commandOutboxKey : commandOutboxKey;
  const oldOutboxKey = pickerId ? pickerStoragePrefix(pickerId) + legacyOutboxKey : legacyOutboxKey;
  let stopped = false;
  const abortRequests = new Set();
  const active = () => { if (stopped) throw Object.assign(new Error('The account or picker changed. No queued change was sent.'), { name: 'AbortError' }); };
  let queue = Promise.resolve(), acknowledged = 0;
  let releaseSession, ownedClientId, ownershipPending, pendingOwnerId, documentActive = true, ackTimer;
  function releaseOwnership() {
    clearTimeout(ackTimer); ackTimer = undefined;
    documentActive = false;
    releaseSession?.(); releaseSession = undefined; ownedClientId = undefined;
  }
  globalThis.addEventListener?.('pagehide', () => {
    // Best effort only: ownership is still held and the answer was persisted.
    // A killed tab may send nothing, so server retirement must remain safe.
    try {
      if (stopped) return;
      requireSecureConnection();
      const record = read();
      if (releaseSession && ownedClientId === record?.clientId && record.session && record.confirmed > acknowledged) {
        Promise.resolve(fetch('/api/action-session', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: acknowledgementBytes(record), keepalive: true, cache: 'no-store' })).catch(() => {});
      }
    } catch {}
    releaseOwnership();
  });
  globalThis.addEventListener?.('pageshow', () => { if (!stopped) documentActive = true; });
  function ensureOwnership(record) {
    active();
    requireSecureConnection();
    if (!documentActive) throw pendingError('Save confirmation paused because this page was closed or suspended. Reopen it to recover the pending save.');
    if (releaseSession && ownedClientId === record.clientId) return;
    if (ownershipPending) return pendingOwnerId === record.clientId ? ownershipPending : ownershipPending.then(() => ensureOwnership(record));
    if (releaseSession) { releaseSession(); releaseSession = undefined; ownedClientId = undefined; acknowledged = 0; }
    const acquired = acquireSession(pickerId ? `${pickerId}.${record.clientId}` : record.clientId);
    const hold = release => {
      if (typeof release !== 'function') throw pendingError('Another tab owns this copied saving session. Return to the original tab, or close it before recovering this tab. No change was sent.');
      if (!documentActive || stopped) { release(); throw pendingError('Save confirmation paused because this page was closed or suspended.'); }
      releaseSession = release; ownedClientId = record.clientId;
    };
    if (!acquired || typeof acquired.then !== 'function') return hold(acquired);
    pendingOwnerId = record.clientId;
    ownershipPending = acquired.then(hold).finally(() => { ownershipPending = undefined; pendingOwnerId = undefined; });
    return ownershipPending;
  }
  const serialize = work => { const task = queue.then(() => { active(); return work(); }); queue = task.catch(() => {}); return task; };
  function read() {
    if (!storage) throw pendingError('Browser session storage is unavailable. Enable it before saving.');
    let raw;
    try {
      if (storage.getItem(oldOutboxKey) !== null) throw pendingError('An older pending save needs recovery. Keep this tab open and check History before saving again.');
      raw = storage.getItem(outboxKey);
    } catch (error) { if (error.pendingCommand) throw error; throw pendingError('The pending save could not be read. Restore browser session storage before saving.'); }
    if (raw === null) return null;
    try {
      const record = JSON.parse(raw);
      if (record.version !== 2 || !uuidPattern.test(record.clientId) || !integer(record.confirmed)
        || (record.session !== null && !validSession(record.session)) || (record.session === null && (record.confirmed !== 0 || record.body !== null))
        || (record.session && record.confirmed !== record.session.sequence)
        || (record.confirmed === 0 ? record.lastReceipt !== null : !validReceipt(record.lastReceipt, idFor(record.session, record.confirmed)))) throw new Error();
      if (record.body !== null) {
        const body = JSON.parse(record.body);
        if (!validCommand(body) || body.requestId !== idFor(record.session, record.confirmed + 1) || body.requestAck !== record.confirmed) throw new Error();
      }
      if (record.paused !== undefined && typeof record.paused !== 'boolean') throw new Error();
      if (record.unsent != null && (record.body !== null || typeof record.unsent !== 'string' || !validCommand(JSON.parse(record.unsent)))) throw new Error();
      return record;
    } catch { throw pendingError('The pending save is unreadable. Keep this tab open and recover its session storage before saving.'); }
  }
  function validCommand(body) {
    return body && integer(body.expectedRevision) && body.command && typeof body.command.type === 'string' && body.command.type !== 'sync-original'
      && (body.acknowledgeDuplicate === undefined || typeof body.acknowledgeDuplicate === 'boolean');
  }
  // Optional inline play-v1 (or compact play-v2) task list for the browser's
  // active foreground view. It travels in the query, so outbox bytes and
  // receipt identity are unchanged.
  const commandPath = inlineTasks => {
    const memberId = inlineTasks?.memberId, projection = inlineTasks?.projection;
    if (typeof memberId !== 'string' || !memberId || (projection !== undefined && projection !== 'duo-sidebar-v1')) return '/api/command?view=play-v1';
    // A compact opt-in names the loaded catalogue; the server answers play-v1
    // for any other catalogue, so the reply is always usable.
    const catalogue = inlineTasks.view === 'play-v2' && typeof inlineTasks.catalogue === 'string' && /^[a-f0-9]{64}$/.test(inlineTasks.catalogue) ? inlineTasks.catalogue : undefined;
    const view = catalogue ? 'play-v2' : 'play-v1';
    return `/api/command?view=play-v1&tasks=${view}&tasksMemberId=${encodeURIComponent(memberId)}${projection ? `&tasksProjection=${projection}` : ''}${catalogue ? `&tasksCatalogue=${catalogue}` : ''}`;
  };
  const commandPayload = body => ({
    expectedRevision: body.expectedRevision,
    command: body.command,
    ...(body.acknowledgeDuplicate === true ? { acknowledgeDuplicate: true } : {}),
  });
  function persist(record) {
    active();
    const value = JSON.stringify(record);
    try { storage.setItem(outboxKey, value); if (storage.getItem(outboxKey) !== value) throw new Error(); }
    catch { throw pendingError('The save confirmation could not be stored. Restore browser session storage before saving again.'); }
  }
  async function request(path, bytes, signal, limit = timeoutMs) {
    active();
    const controller = new AbortController();
    let rejectTimeout;
    const timedOut = new Promise((_, reject) => { rejectTimeout = reject; });
    const stop = () => { controller.abort(); rejectTimeout(new Error('Save request timed out or was paused.')); };
    abortRequests.add(stop);
    signal?.addEventListener('abort', stop, { once: true });
    const deadline = setTimeout(stop, limit);
    try {
      if (signal?.aborted) stop();
      // Bound even a transport or response reader that ignores AbortSignal.
      return await Promise.race([timedOut, (async () => {
        const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: bytes, signal: controller.signal, cache: 'no-store' });
        let value;
        try { value = await response.json(); }
        catch (error) { if (response.ok) throw error; value = {}; }
        return { response, value };
      })()]);
    } finally { abortRequests.delete(stop); clearTimeout(deadline); signal?.removeEventListener('abort', stop); }
  }
  // Ordinary 403s are definitive command refusals (e.g. another player's Undo).
  // Protocol refusals cannot establish the outcome of an earlier dispatch.
  const recoveryCodes = new Set(['ACTION_SESSION_MISMATCH', 'ACTION_SESSION_RETIRED', 'ACTION_SESSION_REQUIRED',
    'ACTION_SESSION_FULL', 'REQUEST_ACKNOWLEDGED', 'REQUEST_ID_MISMATCH', 'REQUEST_SEQUENCE',
    'RECEIPT_CAPACITY', 'ACTION_SESSION_CAPACITY']);
  const fatal = (status, code) => status === 401 || recoveryCodes.has(code);
  const definitive = (status, code) => status === 507 && code === 'STORAGE_BUDGET_EXCEEDED';
  function pausedError(record) {
    const delay = Math.max(0, (record?.retryAt ?? 0) - now());
    const advice = delay > 0 ? `Use Retry save in ${Math.ceil(delay / 1000)} seconds.` : 'Use Retry save to try again.';
    return Object.assign(pendingError(`Save could not be confirmed. Your pending save is kept. ${advice}`), { retryPaused: true, retryAfterMs: delay });
  }
  function pause(record, budget) {
    persist({ ...record, paused: true });
    onRetry({ status: 'paused', attempt: budget.attempts, maxAttempts });
    throw pausedError(record);
  }
  async function retryRequest(path, bytes, signal, record, budget, registration = false, retryPath = path) {
    for (let attempt = 0; ; attempt++) {
      active();
      if (signal?.aborted) throw pendingError('Save confirmation was paused. Its pending request is retained.');
      if (budget.attempts >= maxAttempts || now() >= budget.deadline) pause(record, budget);
      const ownership = ensureOwnership(record); if (ownership) await ownership;
      let result;
      const remaining = budget.deadline - now();
      if (remaining <= 0) pause(record, budget);
      if (record.retryAt > now()) {
        const delay = record.retryAt - now();
        if (delay >= remaining) pause(record, budget);
        await sleep(delay);
        if (signal?.aborted) throw pendingError('Save confirmation was paused. Its pending request is retained.');
        if (now() >= budget.deadline) pause(record, budget);
      }
      budget.attempts++;
      try { result = await request(attempt === 0 ? path : retryPath, bytes, signal, Math.min(timeoutMs, budget.deadline - now())); } catch {}
      if (signal?.aborted) throw pendingError('Save confirmation was paused. Its pending request is retained.');
      active();
      if (result) {
        const { response, value } = result;
        if (fatal(response.status, value?.code)) throw Object.assign(pendingError('Save confirmation needs recovery. Keep this tab open, restore access and check History before saving again.'), {
          status: response.status, code: value?.code, safeToRetry: value?.safeToRetry === true, firstAttempt: attempt === 0 });
        const validAnswer = registration ? validSession(value)
          : integer(value?.state?.revision) && validReceipt(value?.receipt, JSON.parse(bytes).requestId)
            && value.receipt.revision <= value.state.revision;
        // A storage budget refusal happens before publication, so it is definitive.
        if (definitive(response.status, value?.code) || response.status < 500 && response.status !== 429 && (!response.ok || validAnswer)) return result;
        const delay = retryAfterMs(response, now());
        if (delay > 0) { record = { ...record, retryAt: now() + delay }; persist(record); }
      }
      if (budget.attempts >= maxAttempts || now() >= budget.deadline) pause(record, budget);
      onRetry({ status: 'retrying', attempt: budget.attempts, maxAttempts });
      await sleep(Math.min(3000, 250 * 2 ** Math.min(attempt, 4), budget.deadline - now()));
    }
  }
  async function ensureSession(record, signal, budget) {
    const ownership = ensureOwnership(record); if (ownership) await ownership;
    if (!record.session) {
      const { response, value } = await retryRequest('/api/action-session', JSON.stringify({ clientId: record.clientId }), signal, record, budget, true);
      if (!response.ok) throw Object.assign(pendingError(requestError(response, value).message), { status: response.status, code: value?.code });
      if (value.sequence !== 0 || value.acknowledged !== 0) throw pendingError('This save session has unexpected history. Check History before saving again.');
      record = { ...record, session: { slot: value.slot, generation: value.generation, sequence: 0, ...(value.scope ? { scope: value.scope } : {}) } };
      persist(record);
    }
    return record;
  }
  function acknowledgementBytes(record) {
    return JSON.stringify({ clientId: record.clientId,
      acknowledge: { slot: record.session.slot, generation: record.session.generation, sequence: record.confirmed,
        ...(record.session.scope ? { scope: record.session.scope } : {}) } });
  }
  async function acknowledge(record, signal) {
    // Failure is harmless: the next command carries the same confirmed watermark.
    if (!record.session || record.confirmed <= acknowledged || signal?.aborted) return;
    const ownership = ensureOwnership(record); if (ownership) await ownership;
    const owner = releaseSession;
    try {
      const { response, value } = await request('/api/action-session', acknowledgementBytes(record), signal);
      if (owner && releaseSession === owner && ownedClientId === record.clientId && response.ok && value?.slot === record.session.slot && value?.generation === record.session.generation
        && value.scope === record.session.scope
        && integer(value.acknowledged) && value.acknowledged >= record.confirmed) acknowledged = Math.max(acknowledged, record.confirmed);
    } catch {}
  }
  function scheduleAcknowledgement() {
    if (!documentActive) return;
    clearTimeout(ackTimer);
    ackTimer = setTimeout(() => {
      ackTimer = undefined;
      // ACKs only prune retained receipts; their network response must never hold
      // the command queue. A following save carries the same watermark itself.
      Promise.resolve().then(async () => { const record = read(); if (record && !record.body && !record.unsent) await acknowledge(record); }).catch(() => {});
    }, ackDelayMs);
    ackTimer.unref?.();
  }
  return {
    connectionMessage: () => !canSaveAddress() ? insecureAddressMessage : null,
    pending: () => { if (stopped) return null; const record = read(); return record?.body || record?.unsent ? JSON.parse(record.body ?? record.unsent) : null; },
    paused: () => read()?.paused === true,
    lastReceipt: () => read()?.lastReceipt ?? null,
    discard: () => serialize(() => {
      try {
        storage.removeItem(outboxKey); storage.removeItem(oldOutboxKey);
        if (storage.getItem(outboxKey) !== null || storage.getItem(oldOutboxKey) !== null) throw new Error();
      } catch { throw pendingError('The pending save could not be discarded. Restore browser session storage and try again.'); }
      releaseOwnership(); acknowledged = 0; documentActive = true;
    }),
    close: releaseOwnership,
    stop() {
      stopped = true; releaseOwnership();
      for (const abort of abortRequests) abort();
      storage?.removeItem(outboxKey); storage?.removeItem(oldOutboxKey);
    },
    confirm: ({ signal, lazy = false } = {}) => lazy ? (scheduleAcknowledgement(), Promise.resolve())
      : Promise.resolve().then(async () => { clearTimeout(ackTimer); const record = read(); if (record && !record.body && !record.unsent) await acknowledge(record, signal); }),
    // Pre-open a saving session once the writable screen has settled, so the
    // first save avoids an extra registration round trip and disk sync.
    prepare: () => serialize(async () => {
      if (!documentActive || stopped || !canSaveAddress()) return;
      let record = read();
      if (record?.session || record?.body || record?.unsent || record?.paused) return;
      record ??= { version: 2, clientId: uuid(), session: null, confirmed: 0, lastReceipt: null, body: null };
      if (!uuidPattern.test(record.clientId)) return;
      const ownership = ensureOwnership(record); if (ownership) await ownership;
      const { response, value } = await request('/api/action-session', JSON.stringify({ clientId: record.clientId }), undefined, 5000);
      if (!response.ok || !validSession(value) || value.sequence !== 0 || value.acknowledged !== 0 || !documentActive || stopped) return;
      persist({ ...record, session: { slot: value.slot, generation: value.generation, sequence: 0, ...(value.scope ? { scope: value.scope } : {}) } });
    }).catch(() => {}),
    send: (body, { signal, retry = false, inlineTasks } = {}) => serialize(async () => {
      const path = commandPath(inlineTasks);
      let record = read();
      const fresh = !record?.body;
      if (record?.paused && !retry) { onRetry({ status: 'paused' }); throw pausedError(record); }
      const pending = record?.body ?? record?.unsent;
      if (pending && JSON.stringify(body) !== pending) throw pendingError('Confirm the pending save before sending another change.');
      const budget = { attempts: 0, deadline: now() + maxRetryMs };
      if (record?.paused) {
        const ownership = ensureOwnership(record); if (ownership) await ownership;
        record = { ...record, paused: false }; persist(record);
      }
      if (!record?.body) {
        if (!validCommand(body)) throw new TypeError('A valid command and revision are required.');
        record ??= { version: 2, clientId: uuid(), session: null, confirmed: 0, lastReceipt: null, body: null };
        if (!uuidPattern.test(record.clientId)) throw new TypeError('A valid client UUID is required.');
        const unsent = record.unsent ?? JSON.stringify(commandPayload(body));
        const ownership = ensureOwnership(record); if (ownership) await ownership;
        // Keep the reviewed intention even if registration never answers.
        record = { ...record, unsent };
        persist(record);
        record = await ensureSession(record, signal, budget);
        body = JSON.parse(record.unsent);
        if (!Number.isSafeInteger(record.confirmed + 1)) throw pendingError('This save session has reached its sequence limit. Check History before starting another session.');
        const frozen = { requestId: idFor(record.session, record.confirmed + 1), requestAck: record.confirmed, ...commandPayload(body) };
        record = { ...record, body: JSON.stringify(frozen), unsent: null };
        persist(record);
      }
      const plainPath = '/api/command?view=play-v1';
      let result;
      try { result = await retryRequest(fresh ? path : plainPath, record.body, signal, record, budget, false, plainPath); }
      catch (error) {
        // A new, never-ambiguous dispatch, or the server's retained retirement
        // certificate, proves these bytes never committed. Keep the reviewed
        // revision; renewal must not silently rebase the user's action.
        if (error.code !== 'ACTION_SESSION_RETIRED' || !(error.safeToRetry || (fresh && error.firstAttempt))) throw error;
        const pending = JSON.parse(record.body);
        // Persist the new registration identity and original intention together.
        record = { version: 2, clientId: uuid(), session: null, confirmed: 0, lastReceipt: null, body: null,
          unsent: JSON.stringify(commandPayload(pending)) };
        persist(record);
        record = await ensureSession(record, signal, budget);
        record = { ...record, body: JSON.stringify({ requestId: idFor(record.session, 1), requestAck: 0,
          ...commandPayload(pending) }), unsent: null };
        persist(record);
        result = await retryRequest(plainPath, record.body, signal, record, budget, false, plainPath);
      }
      // An ordinary terminal rejection has no committed receipt. The caller may
      // explicitly review new bytes at this same unused sequence.
      record = result.response.ok
        ? { ...record, session: { ...record.session, sequence: record.confirmed + 1 }, confirmed: record.confirmed + 1, lastReceipt: result.value.receipt, body: null }
        : { ...record, body: null };
      delete record.retryAt;
      persist(record);
      onRetry({ status: 'confirmed' });
      if (!documentActive) throw pendingError('Save confirmation paused because this page was closed or suspended. Reopen it to recover the saved outcome.');
      scheduleAcknowledgement();
      return result;
    }),
  };
}

// Reads may retry across a restart. Saves use the durable command outbox above.
export function retryAfterMs(response, now = Date.now()) {
  const raw = response.headers?.get?.('Retry-After')?.trim();
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) {
    const delay = Number(raw) * 1000;
    return Number.isSafeInteger(delay) ? delay : 0;
  }
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

export function requestError(response, value, delay = retryAfterMs(response)) {
  const status = response.status;
  const wait = delay > 0 ? ` Try again in ${Math.ceil(delay / 1000)} seconds.` : ' Try again in a moment.';
  let message = status === 429 ? `Too many requests.${wait}`
    : status === 503 ? `The picker is busy or restarting.${wait}`
    : status === 409 ? value?.code === 'TASK_DETAILS_UNAVAILABLE'
      ? 'The saved task list is ready, but additional calculated details are not available yet.'
      : value?.code === 'TASK_RESULTS_UNAVAILABLE'
      ? 'Saved tasks are not ready yet. Wait for a player to calculate them, then try again.'
      : value?.code === 'DUPLICATE_CHARACTER_NAME'
      ? null
      : 'The saved map changed. Review the latest view and try again.'
    : status === 413 ? 'This request is too large. Use a smaller file or make a smaller change, then try again.'
    : status >= 500 && !(status === 507 && value?.code === 'STORAGE_BUDGET_EXCEEDED') ? 'The picker could not complete this request. Try again in a moment.' : null;
  // Keep ordinary validation guidance, but never display an exception or HTML.
  const detail = value?.message;
  message ??= typeof detail === 'string' && detail.length <= 400 && !/[\r\n<>]|(?:Error:|\bat \w+.*\()|ECONN|\bstack\b/i.test(detail)
    ? detail : 'The request could not be completed. Refresh the view and try again.';
  return Object.assign(new Error(message), { status, code: value?.code, retryAfterMs: delay });
}

export function createRequestReader({ fetch = (...args) => globalThis.fetch(...args), now = () => Date.now(),
  sleep = (ms, signal) => new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(Object.assign(new Error('Request abandoned.'), { name: 'AbortError' })); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  }), maxReadAttempts = 30, maxReadRetryMs = 45000 } = {}) {
  const cooldowns = new Map();
  const read = async (path, options, readJSON) => {
    const key = path.split('?')[0], pending = cooldowns.get(key);
    if (options?.signal?.aborted) throw Object.assign(new Error('Request abandoned.'), { name: 'AbortError' });
    if (pending && pending.until > now()) throw requestError(pending.response, { code: pending.code }, pending.until - now());
    cooldowns.delete(key);
    let response;
    try { response = await fetch(path, options); }
    catch (error) {
      if (error.name === 'AbortError' || error.status) throw error;
      throw new Error('Could not reach the picker. Check your internet connection, then try again.', { cause: error });
    }
    const delay = retryAfterMs(response, now());
    if ([429, 503].includes(response.status) && delay > 0) cooldowns.set(key, { response: { status: response.status }, until: now() + delay });
    let value;
    try { value = await (readJSON ? readJSON(response) : response.json()); }
    catch (error) {
      if (error.name === 'AbortError') throw error;
      if (response.ok) throw new Error('The response was interrupted or unreadable. Try again.', { cause: error });
      value = {};
    }
    if (!value || typeof value !== 'object') {
      if (response.ok) throw new Error('The response was unreadable. Try again.');
      value = {};
    }
    if (cooldowns.has(key)) cooldowns.get(key).code = value.code;
    return { response, value };
  };
  // Only the picker's own restart answers retry by themselves. A busy server,
  // other errors and lost connections stay single-dispatch for the player.
  const restarting = (status, code) => status === 503 && ['PICKER_WARMING', 'PICKER_UPDATING'].includes(code);
  return async (path, options, { retry = true, readJSON } = {}) => {
    const retryable = !options?.method || ['GET', 'HEAD'].includes(options.method.toUpperCase());
    const deadline = now() + maxReadRetryMs;
    for (let attempt = 1; ; attempt++) {
      let result, error;
      try { result = await read(path, options, readJSON); }
      catch (failure) { if (failure.name === 'AbortError' || !restarting(failure.status, failure.code)) throw failure; error = failure; }
      if (!retry || !retryable || attempt >= maxReadAttempts || now() >= deadline || result && !restarting(result.response.status, result.value.code)) {
        if (error) throw error;
        return result;
      }
      const waitMs = error?.retryAfterMs || retryAfterMs(result?.response ?? {}, now()) || Math.min(3000, attempt * 500);
      // Do not automatically wait an unbounded server-provided Retry-After.
      if (waitMs > 3000 || waitMs >= deadline - now()) { if (error) throw error; return result; }
      await sleep(waitMs, options?.signal);
    }
  };
}
