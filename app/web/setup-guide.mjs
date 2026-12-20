import { settingDefinitions } from '../data/settings.mjs';
import { SETUP_GUIDE_PREFERENCE, SETUP_START, CHOOSE_START, setupGuideDismissed, shouldOfferSetupGuide, membersNeedingStart, setupStartPools, startChunkCandidates } from '../core/setup-guide.mjs';

const STEPS = Object.freeze(['roll', 'theme', 'start', 'tour']);
const THEME_LABELS = Object.freeze({ light: 'Light', dark: 'Dark', gray: 'Gray', terminal: 'Terminal', neon: 'Neon', pumpkin: 'Pumpkin', mono: 'Monochrome', winter: 'Winter', autumn: 'Autumn', voyage: 'Voyage' });
const ROLL_CHOICES = Object.freeze([
  { value: false, label: 'Roll 1', help: 'Each roll unlocks one new chunk.' },
  { value: true, label: 'Roll 1 or Roll 2', help: 'Also show Roll 2: roll two chunks and keep one.' },
]);
const TOUR = Object.freeze([
  { id: 'pick', label: 'Roll', help: 'Unlock a new chunk next to your map.' },
  { id: 'roll-two', label: 'Roll two choices', help: 'Roll two chunks, then keep one.' },
  { id: 'undo', label: 'Undo', help: 'Take back the last change.' },
  { id: 'search-open', label: 'Search', help: 'Find a chunk, task or place.' },
  { id: 'helper-open', label: 'Helper', help: 'Plan training and goals.' },
  { id: 'history-open', label: 'Info → History', help: 'See every change and undo older ones.' },
  { id: 'settings-open', label: 'More → Settings', help: 'Change these choices later and reopen this guide.' },
]);

const START_RESULTS = 25;

// A searchable list of chunks a player may start in, by place name or chunk
// number. Uses the random-start rules (walkable surface, F2P, not blacklisted).
// pick(id) saves the choice; it may throw to show the message beside the list.
export function startChunkSearch({ el, button, input, world, plain = value => value, advanced = () => false, settings = {}, member, pick }) {
  const root = el('div', undefined, 'form-stack start-chunk-search'), label = el('label', 'Find a chunk'), search = input('search');
  search.placeholder = advanced() ? 'Place name or chunk number…' : 'Place name, e.g. Lumbridge…';
  search.autocomplete = 'off'; search.className = 'start-chunk-query';
  label.append(search);
  const status = el('p', 'Type a place name to see matching chunks.', 'status-detail'); status.setAttribute('role', 'status');
  const results = el('ul', undefined, 'start-chunk-results');
  const rows = startChunkCandidates(world, member, settings).map(id => {
    const name = plain(world.chunks.get(id)?.name ?? '') || '';
    return { id, name, label: advanced() ? `${name || 'Chunk'} (${id})` : name || `Chunk ${id}`, text: `${name} ${id}`.toLowerCase() };
  }).sort((a, b) => a.label.localeCompare(b.label) || Number(a.id) - Number(b.id));
  // Several chunks can share a place name; number them so each row is distinct.
  const shared = new Map();
  for (const row of rows) shared.set(row.label, (shared.get(row.label) ?? 0) + 1);
  const seen = new Map();
  for (const row of rows) if (shared.get(row.label) > 1) {
    const index = (seen.get(row.label) ?? 0) + 1; seen.set(row.label, index);
    row.label = `${row.label} (area ${index} of ${shared.get(row.label)})`;
  }
  let busy = false;
  const render = () => {
    const query = search.value.trim().toLowerCase();
    results.replaceChildren();
    if (!query) { status.textContent = rows.length ? 'Type a place name to see matching chunks.' : 'No chunk can be a start under the current rules.'; return; }
    const found = rows.filter(row => row.text.includes(query));
    status.textContent = !found.length ? 'No starting chunk matches that search.'
      : `${found.length} matching ${found.length === 1 ? 'chunk' : 'chunks'}${found.length > START_RESULTS ? ` · showing the first ${START_RESULTS}, refine your search` : ''}`;
    for (const row of found.slice(0, START_RESULTS)) {
      const item = el('li', undefined, 'start-chunk-result'), choose = button('Start here', async () => {
        if (busy) return;
        busy = true; for (const node of results.querySelectorAll('button')) node.disabled = true;
        status.textContent = `Saving ${row.label} as the start…`;
        try { await pick(row.id, row.label); }
        catch (error) { status.textContent = error?.message || String(error); }
        finally { busy = false; for (const node of results.querySelectorAll?.('button') ?? []) node.disabled = false; }
      });
      choose.setAttribute('aria-label', `Start at ${row.label}`);
      item.append(el('span', row.label), choose); results.append(item);
    }
  };
  search.addEventListener('input', render);
  root.append(label, status, results);
  return { root, search, render };
}

// A short walkthrough for a new group. Every choice saves through the normal
// set-preference, setup-start and choose-start commands, so History and Undo apply.
export function createSetupGuide(ctx) {
  const { el, button, input } = ctx;
  let root, settled = true, memberId;
  const definition = id => (ctx.settingDefinitions ?? settingDefinitions).find(item => item.id === id);
  const allowed = () => ctx.canWrite() && !ctx.sandboxActive?.();
  const member = () => ctx.state().members.find(item => item.id === memberId);
  const chunkName = id => {
    const name = ctx.world?.()?.chunks?.get(String(id))?.name, plain = name ? (ctx.plain?.(name) ?? name) : '';
    return ctx.advanced?.() ? `${plain || 'Chunk'} (${id})` : plain || `Chunk ${id}`;
  };
  const bankName = bank => ctx.advanced?.() ? `${bank.bankName ?? bank.bank ?? bank.place} (${bank.chunkId})` : bank.bankName ?? bank.bank ?? bank.place;

  ctx.dialog?.addEventListener?.('close', () => {
    // Closing the guide with × or Escape counts as skipping it. A close queued
    // by the dialog this guide replaced arrives while the guide is open.
    if (!settled && root && !ctx.isDialogOpen?.() && ctx.dialogContent?.()?.contains?.(root)) void dismiss('skipped', false);
  });

  async function savePreference(preferenceId, value) {
    if (!allowed() || ctx.preferences(memberId)[preferenceId] === value) return;
    await ctx.command({ type: 'set-preference', memberId, preferenceId, value });
  }

  async function dismiss(value, close = true) {
    settled = true;
    // Skipping a reopened guide keeps the earlier dismissal; finishing records it.
    const keep = value === 'skipped' && setupGuideDismissed(ctx.preferences(memberId));
    try { if (!keep) await savePreference(SETUP_GUIDE_PREFERENCE, value); }
    catch (error) { ctx.showError?.(error); }
    if (close) ctx.closeDialog?.();
  }

  function choice(name, label, help, checked, change) {
    const control = input('radio'); control.name = name; control.checked = checked;
    const row = el('label', undefined, 'setup-guide-choice'), copy = el('span');
    copy.append(el('strong', label)); if (help) copy.append(el('span', help, 'field-help'));
    row.append(control, copy); control.addEventListener('change', () => { if (control.checked) change(control); });
    return row;
  }

  function preferenceChoices(name, legend, preferenceId, options) {
    const group = el('fieldset', undefined, 'setup-guide-group'), status = el('p', undefined, 'setup-guide-status');
    status.setAttribute('role', 'status'); group.append(el('legend', legend));
    const current = ctx.preferences(memberId)[preferenceId];
    for (const option of options) group.append(choice(name, option.label, option.help, option.value === current, async () => {
      const controls = group.querySelectorAll?.('input') ?? [];
      for (const node of controls) node.disabled = true;
      status.textContent = 'Saving…';
      try { await savePreference(preferenceId, option.value); status.textContent = 'Saved.'; }
      catch (error) {
        const saved = ctx.preferences(memberId)[preferenceId];
        for (const [index, node] of [...controls].entries()) node.checked = options[index].value === saved;
        status.textContent = error.message;
      }
      finally { for (const node of controls) node.disabled = false; }
    }));
    group.append(status); return group;
  }

  const steps = () => ctx.canNameCharacter?.(memberId) === true ? ['name', ...STEPS] : STEPS;

  function nameStep(body, nextButton, current, advance) {
    body.append(el('h3', 'Name your character'), el('p', 'Enter your RuneScape name, or leave it blank for now. You can change it anytime in Account.', 'section-intro'));
    const savedName = member()?.runescapeName ?? '';
    const form = el('form', undefined, 'form-stack setup-guide-name-form');
    const label = el('label', 'RuneScape name (optional)'), field = input('text');
    field.name = 'runescapeName'; field.maxLength = 12; field.autocomplete = 'off'; field.placeholder = 'e.g. Ash'; field.value = savedName;
    label.append(field);
    const duplicate = el('label', undefined, 'invite-check'), acknowledge = input('checkbox');
    duplicate.hidden = true;
    duplicate.append(acknowledge, el('span', 'Keep this RuneScape name on both characters in my login.'));
    const status = el('p', undefined, 'setup-guide-status'); status.setAttribute('role', 'status');
    form.append(label, duplicate, status);
    body.append(form);
    let busy = false;
    const syncNextLabel = () => {
      const value = field.value.trim();
      nextButton.textContent = value && value !== savedName ? 'Save & next' : !savedName && !value ? 'Leave unnamed' : 'Next';
    };
    field.addEventListener('input', () => {
      if (!duplicate.hidden) { acknowledge.checked = false; duplicate.hidden = true; }
      if (status.textContent) status.textContent = '';
      syncNextLabel();
    });
    syncNextLabel();
    const submit = async () => {
      if (busy || !current()) return;
      const value = field.value.trim();
      if (!value || value === savedName) { advance(); return; }
      busy = true; field.disabled = acknowledge.disabled = nextButton.disabled = true;
      status.textContent = 'Saving…';
      try {
        await ctx.command({ type: 'set-runescape-name', memberId, name: value, ...(acknowledge.checked ? { acknowledgeDuplicate: true } : {}) });
        if (!current()) return;
        ctx.onCharacterNamed?.(memberId, value);
        advance();
      } catch (error) {
        if (!current()) return;
        if (error?.code === 'DUPLICATE_CHARACTER_NAME') duplicate.hidden = false;
        status.textContent = error?.message || String(error);
        busy = false; field.disabled = acknowledge.disabled = nextButton.disabled = false;
      }
    };
    form.addEventListener('submit', event => { event.preventDefault(); void submit(); });
    return submit;
  }

  function rollStep(body) {
    body.append(el('h3', 'How do you want to roll?'), el('p', 'Roll 1 unlocks one chunk. Roll 2 shows two chunks and you keep one. You can change this later in Settings.', 'section-intro'));
    if (!definition('roll2')) { body.append(el('p', 'This game has no roll style setting.', 'field-help')); return; }
    body.append(preferenceChoices('setup-guide-roll', 'Roll style', 'roll2', ROLL_CHOICES));
  }

  function themeStep(body) {
    body.append(el('h3', 'Pick a theme'), el('p', ctx.state().members.length === 1 ? 'Choose the colours for your picker.' : ctx.state().members.length === 2 ? 'Choose the colours for your picker. Your partner keeps their own theme.' : 'Choose the colours for your picker. Other players keep their own themes.', 'section-intro'));
    const theme = definition('theme');
    if (!theme?.options?.length) { body.append(el('p', 'This game has no theme setting.', 'field-help')); return; }
    body.append(preferenceChoices('setup-guide-theme', 'Theme', 'theme', theme.options.map(value => ({ value, label: THEME_LABELS[value] ?? value }))));
  }

  function startResults(body, rows) {
    const list = el('ul', undefined, 'setup-guide-starts');
    for (const row of rows) list.append(el('li', `${row.name}: ${row.place}`));
    body.append(list);
  }

  // The exact-start option: one choose-start command for the guide's player,
  // so History and Undo treat the unlock and starting chunk as one change.
  function pickArea(owner, state, current, refresh) {
    const area = el('details', undefined, 'setup-guide-pick');
    area.append(el('summary', state.members.length === 1 ? 'Pick a specific chunk' : `Pick a specific chunk for ${owner.name}`));
    const settings = ctx.ruleSettings?.() ?? {};
    const picker = startChunkSearch({ el, button, input, world: ctx.world?.() ?? { surface: new Set(), chunks: new Map() }, plain: ctx.plain, advanced: ctx.advanced, settings, member: owner,
      pick: async (chunkId, label) => {
        if (!allowed() || !current()) return;
        await ctx.command({ type: CHOOSE_START, memberId: owner.id, chunkId }, ctx.state().revision);
        if (!current()) return;
        ctx.centerOnChunk?.(chunkId);
        refresh?.(`Saved: ${owner.name} starts at ${label}. Use Undo or History to change it.`);
      } });
    area.append(el('p', 'Search by place name. Only walkable chunks you could roll as a start are listed.', 'field-help'), picker.root);
    area.addEventListener('toggle', () => { if (area.open) picker.search.focus?.(); });
    return area;
  }

  // Players rebuilding a map they play elsewhere unlock its chunks from a
  // pasted list instead of rolling a start: one unlock-chunks command.
  function bringArea() {
    const area = el('details', undefined, 'setup-guide-pick');
    area.append(el('summary', 'Bring a map you already play'),
      el('p', 'Paste the chunk numbers of a map you play elsewhere, review them, then unlock them all as one change. Undo reverses it.', 'field-help'),
      button('Unlock chunks from a list', () => ctx.openUnlockChunks()));
    return area;
  }

  async function startStep(body, current, notice, refresh) {
    const solo = ctx.state().members.length === 1;
    body.append(el('h3', 'Your starting chunk'), el('p', `Roll a start from the reviewed F2P banks${solo ? '' : ', with different banks for each of you where possible'}, or pick the exact chunk you want.`, 'section-intro'));
    if (notice) { const saved = el('p', notice, 'setup-guide-status'); saved.setAttribute('role', 'status'); body.append(saved); }
    const state = ctx.state(), waiting = membersNeedingStart(state);
    if (!waiting.length) {
      body.append(el('p', 'Everyone already has a starting chunk.'));
      startResults(body, state.members.map(owner => ({ name: owner.name, place: chunkName(owner.preferences?.startingChunk || owner.unlocked[0]) })));
      return;
    }
    const rollArea = el('div', undefined, 'setup-guide-roll-start');
    body.append(rollArea);
    const own = waiting.find(owner => owner.id === memberId);
    const pickNode = own ? pickArea(own, state, current, refresh) : null;
    if (pickNode) body.append(pickNode);
    const bringNode = own && ctx.openUnlockChunks ? bringArea() : null;
    if (bringNode) body.append(bringNode);
    const status = el('p', 'Loading starting banks…', 'setup-guide-status'); status.setAttribute('role', 'status'); rollArea.append(status);
    const retry = button('Retry', loadBanks);
    retry.hidden = true; rollArea.append(retry);
    return loadBanks();

    async function loadBanks() {
      if (!allowed() || !current() || retry.disabled) return;
      retry.disabled = true; retry.hidden = true;
      status.textContent = 'Loading starting banks…';
      let data;
      try { data = ctx.supportsFeature?.('rsCatalogues') === false ? {} : (await ctx.api('/api/members-start')).data; }
      catch (error) {
        if (!current()) return;
        status.textContent = `Could not load starting banks: ${error?.message || 'Please try again.'}`;
        retry.hidden = false; retry.disabled = false;
        return;
      }
      if (!current()) return;
      const pools = setupStartPools(data, state), banks = pools[0]?.banks ?? [];
      if (!banks.length) { status.textContent = own ? 'This game has no starting-bank list yet. Pick a specific chunk below, or finish setup and choose a random starting chunk on the main screen.' : 'This game has no starting-bank list yet. Finish setup, then choose a random starting chunk or import a map on the main screen.'; return; }
      status.textContent = '';
      rollArea.append(el('p', `Rolls for: ${waiting.map(owner => owner.name).join(' and ')}.`));
      const list = el('details', undefined, 'setup-guide-banks'), names = el('ul');
      list.append(el('summary', `${banks.length} ${banks.length === 1 ? 'bank' : 'banks'} in the pool`));
      for (const bank of banks) names.append(el('li', bankName(bank)));
      list.append(names); rollArea.append(list);
      const roll = button(waiting.length === 1 ? 'Roll a starting bank' : 'Roll starting banks', async () => {
        if (!allowed() || !current()) return;
        const latest = ctx.state(), latestPools = setupStartPools(data, latest);
        if (latestPools.map(pool => pool.memberId).join() !== pools.map(pool => pool.memberId).join()) { status.textContent = 'The maps changed. Go Back and open this step again.'; roll.disabled = true; return; }
        roll.disabled = true; status.textContent = 'Saving your start…';
        try {
          // One setup-start command rolls every waiting map on the server: one History entry, one Undo.
          const response = await ctx.command({ type: SETUP_START }, latest.revision);
          if (!current()) return;
          const saved = response?.state ?? ctx.state(), event = [...(saved.history ?? [])].reverse().find(row => row.type === SETUP_START);
          const starts = event?.command?.starts ?? [];
          if (!starts.length) throw new Error('The starts were saved, but could not be shown. Check History.');
          const shown = starts.find(start => start.memberId === memberId) ?? starts[0];
          ctx.centerOnChunk?.(shown.chunkId);
          if (pickNode) pickNode.hidden = true;
          if (bringNode) bringNode.hidden = true;
          status.textContent = 'Saved. Use Undo or History to change it.';
          startResults(rollArea, starts.map(start => ({ name: latest.members.find(owner => owner.id === start.memberId)?.name ?? start.memberId,
            place: bankName(banks.find(bank => bank.chunkId === start.chunkId) ?? { place: start.place, chunkId: start.chunkId }) })));
        } catch (error) { if (current()) { status.textContent = error.message; roll.disabled = false; } }
      }, 'primary-action');
      rollArea.append(roll);
    }
  }

  function tourStep(body) {
    body.append(el('h3', 'Main buttons'));
    const list = el('dl', undefined, 'setup-guide-tour');
    for (const item of TOUR) {
      const node = ctx.control?.(item.id);
      if (ctx.control && (!node || node.hidden)) continue;
      list.append(el('dt', item.label), el('dd', item.help));
    }
    list.append(el('dt', 'The map'), el('dd', 'Click or tap a chunk to see its details and tasks.'));
    if (ctx.isPhone?.()) list.append(el('dt', 'Map, Tasks, More'), el('dd', 'On a phone, switch views with the tabs at the bottom.'));
    if (ctx.guest?.()) {
      body.append(list, el('h3', 'Keep your browser save'), el('p', 'Export / Import downloads your save. Groups and invite links need an account.'));
      return;
    }
    body.append(list, el('h3', ctx.state().members.length === 2 ? 'Invite your partner' : 'Invite friends'));
    if (ctx.isGroupOwner?.()) {
      body.append(el('p', 'Make a player invitation link from your account menu (Invite players). Each link is private: send it only to the friend you want to invite.'));
      body.append(button('Finish and open player invitations', async () => { await dismiss('finished', false); ctx.openGroupInvites?.(); }));
    } else if (ctx.isAdmin?.()) {
      body.append(el('p', 'Make a player link for them in Admin → Invite links. Each link is private: send it only to them.'));
      body.append(button('Finish and open invite links', async () => { await dismiss('finished', false); ctx.openInvites?.(); }));
    } else if (ctx.isMultiPicker?.()) {
      body.append(el('p', 'Ask the group owner to send them a player invitation link from their account menu (Invite players).'));
    } else body.append(el('p', 'Ask whoever runs the picker to send them a player link from Admin → Invite links.'));
  }

  function navigate(index) {
    // Only explicit step navigation transfers focus. Capture ownership before
    // replacing the focused control; never wait for starting-bank data to load.
    const focusStep = ctx.isDialogOpen?.() && root?.contains(root.ownerDocument?.activeElement);
    return render(index, focusStep);
  }

  function render(index, focusStep = false, notice) {
    if (!allowed()) return;
    const stepList = steps(), step = stepList[index], node = el('div', undefined, 'setup-guide'), body = el('div', undefined, 'setup-guide-body');
    node.dataset.step = step;
    const who = member()?.name;
    const forLabel = who && who !== 'Unnamed character' ? ` · For ${who}` : '';
    node.append(el('p', `Step ${index + 1} of ${stepList.length}${forLabel}`, 'setup-guide-progress'), body);
    const actions = el('div', undefined, 'setup-guide-actions');
    if (index < stepList.length - 1) actions.append(button('Skip setup', () => dismiss('skipped'), 'setup-guide-skip'));
    if (index > 0) actions.append(button('Back', () => navigate(index - 1)));
    let onNext = () => navigate(index + 1);
    const nextButton = index < stepList.length - 1 ? button('Next', () => onNext(), 'primary-action') : button('Finish', () => dismiss('finished'), 'primary-action');
    actions.append(nextButton);
    node.append(actions);
    root = node; settled = false;
    const generation = ctx.openDialog('Setup guide', node);
    const current = () => root === node && (ctx.dialogCurrent?.(generation) ?? true);
    let pending;
    if (step === 'name') onNext = nameStep(body, nextButton, current, () => navigate(index + 1));
    else if (step === 'roll') rollStep(body);
    else if (step === 'theme') themeStep(body);
    else if (step === 'start') pending = startStep(body, current, notice, message => { if (current()) return render(index, true, message); });
    else tourStep(body);
    if (focusStep && current()) {
      const heading = body.querySelector('h3');
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
    return pending;
  }

  function open() {
    if (!allowed()) return;
    memberId = ctx.memberId();
    return render(0);
  }

  function offer() {
    const id = ctx.memberId();
    if (ctx.isDialogOpen?.() || !shouldOfferSetupGuide({ state: ctx.state(), canWrite: ctx.canWrite(), sandbox: ctx.sandboxActive?.(), preferences: ctx.preferences(id) })) return false;
    void open(); return true;
  }

  return { open, offer, dismissed: () => setupGuideDismissed(ctx.preferences(ctx.memberId())) };
}

// Wires the guide to the main screen: offered once startup has the save and
// session, and reopened from Settings.
export function createScreenSetupGuide(c) {
  const guide = createSetupGuide({
    el: c.el, button: c.button, input: c.input, openDialog: c.openDialog, closeDialog: c.closeDialog, dialogCurrent: c.dialogCurrent,
    isDialogOpen: () => c.$('tool-dialog').open, dialog: c.$('tool-dialog'), dialogContent: () => c.$('dialog-content'),
    command: c.command, api: c.api, state: () => c.state, memberId: () => c.memberId, preferences: c.preferences,
    canWrite: c.canWrite, sandboxActive: () => !!c.sandbox?.active, advanced: c.advanced, supportsFeature: c.supportsFeature,
    world: () => c.world, plain: c.plain, centerOnChunk: id => c.map?.centerOnChunk(id), showError: c.showError,
    ruleSettings: () => c.registry?.resolve?.(c.state.rules) ?? {},
    control: id => c.$(id), isPhone: () => !c.$('phone-tabs')?.hidden, isAdmin: () => c.sessionAdmin, guest: () => c.panelContext.guest === true,
    isGroupOwner: () => c.panelContext?.account?.isOwner?.() === true, isMultiPicker: () => c.panelContext?.account?.isMultiPicker?.() === true,
    canNameCharacter: id => c.panelContext?.account?.isMultiPicker?.() === true && c.panelContext?.canRenameMember?.(id) === true && c.supportsFeature?.('externalNames') !== false,
    onCharacterNamed: (_id, name) => c.panelContext?.account?.syncCharacterName?.(name),
    openInvites: () => c.$('invites-open')?.click(), openGroupInvites: () => c.panelContext?.account?.openInvites?.(),
    openUnlockChunks: () => c.unlockChunks?.open(),
  });
  c.setupGuide = guide;
  if (c.panelContext) c.panelContext.setupGuide = guide.open;
  const start = c.start;
  c.start = async (...args) => { const result = await start(...args); guide.offer(); return result; };
}
