import { gameStorage } from './screen-save-status.mjs';
import { createUsageCounter, dialogUsageId, handleUsageControl, USAGE_LEGACY_OFF_KEY, USAGE_STORAGE_KEY, usageLoginKey } from './usage-client.mjs';
import { usageSummary } from './usage-model.mjs';

const observedPanels = ['chunk-info', 'map-display-panel', 'map-pins-panel', 'pending-panel', 'pool-ranking-panel', 'phone-task-panel', 'phone-more'];

const scopedKey = /^picker\.scope\.(.+)\.picker\.usage-enabled$/;
const keys = storage => { const list = []; for (let i = 0; i < (storage?.length ?? 0); i++) list.push(storage.key(i)); return list; };
const scopeOwner = encoded => { try { const scope = JSON.parse(decodeURIComponent(encoded)); return Array.isArray(scope) && typeof scope[0] === 'string' ? scope[0] : undefined; } catch { return undefined; } };
const readList = value => { try { const list = JSON.parse(value ?? '[]'); return Array.isArray(list) ? list.filter(id => typeof id === 'string') : []; } catch { return []; } };

// waitForSession: count nothing until applySession has found where the choice lives.
export function createScreenUsage(c, { storage: providedStorage, now = () => new Date(), waitForSession = false,
  localStorage: browserStorage = () => globalThis.localStorage } = {}) {
  const storage = providedStorage ?? (() => { try { return gameStorage(); } catch { return undefined; } })();
  let loginKey, saving = Promise.resolve(), inflight = 0, choiceVersion = 0, lastSwitch;
  const syncSwitch = () => { if (lastSwitch?.isConnected) lastSwitch.checked = counter.enabled; };
  const local = () => { try { return browserStorage(); } catch { return undefined; } };
  const sessionFetch = (...args) => c.panelContext?.pickerSession ? c.panelContext?.pickerSession.fetch(...args) : globalThis.fetch(...args);
  // The browser remembers an unconfirmed "off", so a failed save is retried and never lost.
  // An "on" clears it and is never replayed. Only the latest save may clear the marker.
  function saveLogin(key, value) {
    const mine = ++choiceVersion; inflight++;
    try { if (value) local()?.removeItem(key); else local()?.setItem(key, 'false'); } catch {}
    // A stalled save must not hold counts back for ever.
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(15000) : undefined;
    saving = saving.then(async () => {
      const response = await sessionFetch('/api/usage/preference', { method: 'POST', credentials: 'same-origin', signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: value }) });
      if (response.ok && mine === choiceVersion && local()?.getItem(key) === String(value)) local().removeItem(key);
    }).catch(() => {}).finally(() => { inflight--; });
    return saving;
  }
  function retryLogin() {
    if (!loginKey) return;
    let value; try { value = local()?.getItem(loginKey); } catch {}
    if (value === 'false') void saveLogin(loginKey, false);
  }
  // Before startup clears the previous picker scope, note which logins had switched
  // counting off there, so applySession can carry the choice over.
  function stageLegacy() {
    const storageNow = local(); if (!storageNow) return;
    try {
      const owners = new Set(readList(storageNow.getItem(USAGE_LEGACY_OFF_KEY)));
      for (const key of keys(storageNow)) {
        const match = scopedKey.exec(key ?? ''), owner = match && scopeOwner(match[1]);
        if (!match || storageNow.getItem(key) !== 'false') continue;
        if (owner) owners.add(owner);
        // A scope without a login (an invitation link) keeps its choice browser-wide.
        // Nothing writes these scoped keys any more, so an old "off" wins over the browser-wide key.
        else storageNow.setItem(USAGE_STORAGE_KEY, 'false');
      }
      if (owners.size) storageNow.setItem(USAGE_LEGACY_OFF_KEY, JSON.stringify([...owners]));
    } catch {}
  }
  // A session recheck carries the login's current choice, for example an opt-in made on
  // another device. It is applied unless this page has a choice of its own on the way.
  function sessionChecked(next, version) {
    if (!loginKey || inflight || version !== choiceVersion || next?.usageCounting?.scope !== 'login' || usageLoginKey(next.accountId) !== loginKey) return;
    let unsent; try { unsent = local()?.getItem(loginKey); } catch {}
    if (unsent == null) { counter.apply(next.usageCounting.enabled === true); syncSwitch(); }
  }
  // While a choice is being saved, counts wait: the server's answer to them may predate it.
  const counter = createUsageCounter({ storage, now, waitForPreference: waitForSession, beforeFlush: retryLogin, deferFlush: () => inflight > 0,
    onDisable: () => { c.perfHud?.discardInteractions?.(); syncSwitch(); },
    fetch: sessionFetch,
    actor: () => c.state ? c.sessionReadOnly ? 'viewer' : c.sessionMember ?? c.state.members[0]?.id : undefined,
    width: () => globalThis.innerWidth ?? 1024,
    beacon: (url, body) => c.panelContext?.pickerSession?.enabled ? false : globalThis.navigator?.sendBeacon?.(url, body),
  });
  // Registry logins keep the choice on the server. Other sessions keep one browser-wide
  // key outside the picker scope, which sign-out and character switches leave alone.
  function applySession(session) {
    const storageNow = local(), accountId = session?.account?.id ?? session?.accountId;
    if (session?.usageCounting?.scope === 'login' && typeof accountId === 'string') {
      loginKey = usageLoginKey(accountId);
      // Earlier releases kept an opt-out under this login's character scopes. Carry it over;
      // the old copies go only once the login key holds it.
      stageLegacy();
      let carried = false, unsaved, staged = [];
      const legacy = [];
      try {
        staged = readList(storageNow?.getItem(USAGE_LEGACY_OFF_KEY));
        if (staged.includes(accountId)) carried = true;
        for (const key of keys(storageNow)) {
          const match = scopedKey.exec(key ?? '');
          if (!match || scopeOwner(match[1]) !== accountId) continue;
          if (storageNow.getItem(key) === 'false') carried = true;
          legacy.push(key);
        }
      } catch {}
      try {
        if (carried && storageNow?.getItem(loginKey) == null) storageNow.setItem(loginKey, 'false');
        unsaved = storageNow?.getItem(loginKey);
        if (!carried || unsaved != null) {
          for (const key of legacy) storageNow.removeItem(key);
          const rest = staged.filter(id => id !== accountId);
          if (rest.length) storageNow.setItem(USAGE_LEGACY_OFF_KEY, JSON.stringify(rest)); else storageNow.removeItem(USAGE_LEGACY_OFF_KEY);
        }
      } catch {}
      // An unconfirmed opt-in from an earlier page is dropped: the server's choice may be newer.
      if (unsaved === 'true') { try { storageNow.removeItem(loginKey); } catch {} unsaved = undefined; }
      const enabled = unsaved === 'false' || carried ? false : session.usageCounting.enabled === true;
      counter.usePreference({ enabled, save: value => saveLogin(loginKey, value) });
      if (unsaved === 'false') retryLogin(); else if (carried) void saveLogin(loginKey, false);
      return;
    }
    if (!storageNow) { counter.useStorage(storage); return; }
    const device = { getItem: key => storageNow.getItem(key), setItem: (key, value) => storageNow.setItem(key, value) };
    // An opt-out saved under this picker's scope by an earlier release becomes browser-wide.
    // The browser-wide key, once written, is the choice; the old scoped copies go so a later
    // opt-in is not undone on reload.
    try {
      const scoped = keys(storageNow).filter(key => scopedKey.test(key ?? ''));
      if (scoped.some(key => storageNow.getItem(key) === 'false')) device.setItem(USAGE_STORAGE_KEY, 'false');
      if (device.getItem(USAGE_STORAGE_KEY) != null) for (const key of scoped) storageNow.removeItem(key);
    } catch {}
    counter.useStorage(device);
  }
  let started = false, currentDialog;
  const visibility = new Map();
  function panelOpened(id) {
    const panel = c.$(id); if (!panel || panel.hidden) { visibility.set(id, false); return; }
    if (!visibility.get(id)) counter.count(`dom:${id}`);
    visibility.set(id, true);
  }
  function settingsRow() {
    const row = c.el('div', undefined, 'rule-row settings-option'), text = c.el('div', undefined, 'field-copy');
    text.append(c.el('strong', 'Count which windows I use'), c.el('p', 'Only the administrator can see usage counts and combined action times, failures and repeated clicks. These stay on this picker. Switch off to stop sharing them.', 'field-help'), Object.assign(c.el('a', 'What this site stores', 'standalone-link'), { href: '/privacy', target: '_blank', rel: 'noopener noreferrer' }));
    const input = c.input('checkbox'); input.id = 'usage-enabled'; input.setAttribute('role', 'switch');
    input.setAttribute('aria-label', 'Count which windows I use'); input.checked = counter.enabled;
    if (counter.scope === 'login') text.append(c.el('p', 'Your choice follows your login to every character and device.', 'field-help'));
    input.addEventListener('change', () => counter.setEnabled(input.checked)); row.append(text, input);
    lastSwitch = input;
    return row;
  }
  const openSettings = () => c.openDialog('Settings', settingsRow());
  async function openView() {
    if (!c.sessionAdmin) return;
    await counter.flush();
    const root = c.el('div', undefined, 'usage-view'), status = c.el('p', 'Loading counts…', 'status-detail');
    root.append(status); const generation = c.openDialog('Usage', root);
    const payload = await c.api('/api/usage'); if (!c.dialogCurrent(generation)) return;
    const controls = c.el('div', undefined, 'usage-controls');
    const person = c.select([...c.state.members.map(member => ({ value: member.id, label: member.name })), { value: 'viewer', label: 'Viewers' }, ...(payload.counts.some(row => row.actor === 'unlinked') ? [{ value: 'unlinked', label: 'Unlinked invites' }] : [])], c.sessionMember ?? c.state.members[0]?.id);
    const period = c.select([{ value: '7', label: 'Last 7 days' }, { value: '30', label: 'Last 30 days' }], '7');
    const device = c.select([{ value: 'all', label: 'Phone and desktop' }, { value: 'phone', label: 'Phone' }, { value: 'desktop', label: 'Desktop' }], 'all');
    controls.append(c.field('Person', person), c.field('Period', period), c.field('Device', device));
    const output = c.el('div'), note = c.el('p', 'Counts start when this feature is enabled; devices with counting off leave no counts.', 'field-help');
    const exportButton = c.button('Export JSON', () => c.download(payload, 'picker-usage.json'));
    root.replaceChildren(note, controls, status, output, exportButton);
    function render() {
      const summary = usageSummary(payload.counts, { actor: person.value, days: Number(period.value), device: device.value, now: now() });
      status.textContent = `${summary.total.toLocaleString()} opens and uses · ${summary.start} to ${summary.end} UTC`;
      const heading = c.el('h3', 'Most used'), scroll = c.el('div', undefined, 'usage-table-scroll');
      const table = c.el('table', undefined, 'usage-table'), caption = c.el('caption', 'The 30 most-used windows and controls');
      const head = c.el('thead'), headings = c.el('tr');
      for (const label of ['Window or control', 'Count', 'Phone', 'Desktop']) { const cell = c.el('th', label); cell.scope = 'col'; headings.append(cell); }
      head.append(headings); const body = c.el('tbody');
      for (const event of summary.top) {
        const row = c.el('tr'), label = c.el('th'); label.scope = 'row';
        label.append(c.el('span', event.label), c.el('small', event.kind === 'open' ? 'Opened' : 'Used', 'usage-kind'));
        row.append(label, ...[event.total, event.phone, event.desktop].map(value => c.el('td', value.toLocaleString()))); body.append(row);
      }
      table.append(caption, head, body); scroll.append(table);
      const unused = c.details(`No counts in this period (${summary.unused.length})`), list = c.el('ul', undefined, 'usage-unused');
      for (const event of summary.unused) list.append(c.el('li', `${event.label} (${event.kind === 'open' ? 'opened' : 'used'})`));
      unused.append(c.el('p', 'These registered windows and controls have no recorded counts for this person and device selection.', 'field-help'), list);
      output.replaceChildren(heading, summary.top.length ? scroll : c.el('p', 'No counts yet.', 'empty-list'), unused);
    }
    for (const control of [person, period, device]) control.addEventListener('change', render);
    render();
  }
  c.usage = { ...counter, settingsRow, panelOpened, openSettings, openView, applySession, stageLegacy, sessionChecked, get choiceVersion() { return choiceVersion; },
    dialogOpened(title, nodes, wasOpen) {
      const id = dialogUsageId(title, nodes);
      if (!wasOpen || currentDialog !== id) counter.count(id);
      currentDialog = id;
    },
    pageOpened(id) { counter.count(id); },
    get enabled() { return counter.enabled; },
    get scope() { return counter.scope; },
    start() {
      if (started || !c.state) return; counter.refreshPreference(); started = true;
      const button = c.$('usage-open'); if (button) { button.hidden = !c.sessionAdmin; button.addEventListener('click', () => { void openView().catch(c.showError); }); }
      if (c.sessionReadOnly) {
        const privacy = c.button('Usage settings', openSettings);
        privacy.id = 'usage-settings-open'; c.$('more-tools')?.querySelector('.more-tools-menu')?.prepend(privacy);
      }
      const listener = event => handleUsageControl(event, counter.count, c.perfHud?.interactions?.control);
      for (const name of ['click', 'change']) document.addEventListener(name, listener, true);
      document.addEventListener('toggle', event => {
        if (event.target?.open && ['recent-panel', 'backlog-details', 'completed-details'].includes(event.target.id)) counter.count(`dom:${event.target.id}`);
        if (event.target?.open && event.target.dataset?.usage === 'tasks:accessible-areas') counter.count('tasks:accessible-areas');
      }, true);
      c.$('tool-dialog')?.addEventListener('close', () => { if (!c.$('tool-dialog').open) currentDialog = undefined; });
      if (typeof MutationObserver === 'function') {
        const observer = new MutationObserver(records => { for (const { target } of records) panelOpened(target.id); });
        for (const id of observedPanels) { const node = c.$(id); if (node) { panelOpened(id); observer.observe(node, { attributes: true, attributeFilter: ['hidden'] }); } }
      }
      globalThis.addEventListener?.('pagehide', () => { counter.stop(); void counter.flush(true); });
      globalThis.addEventListener?.('pageshow', () => { counter.refreshPreference(); counter.start(); });
      globalThis.addEventListener?.('storage', event => {
        if (event.key === USAGE_STORAGE_KEY) counter.refreshPreference();
        else if (loginKey && event.key === loginKey && ['true', 'false'].includes(event.newValue)) counter.apply(event.newValue === 'true');
      });
      counter.count('region:application'); counter.start();
    },
  };
}
