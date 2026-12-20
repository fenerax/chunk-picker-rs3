import { characterLabel, characterDetails, createCharacterForm } from './character-menu.mjs';
import { ownerInviteControls } from './group-invites.mjs';
import { handoverControls } from './group-handover.mjs';
import { departureControls } from './group-departure.mjs';
import { deletionControls } from './character-deletion.mjs';
const providerNames = { discord: 'Discord', google: 'Google' };
const providersFor = account => [...new Set([...(account?.providers ?? []), ...(account?.identities ?? []).map(identity => identity.provider), account?.provider].filter(provider => Object.hasOwn(providerNames, provider)))];

export function createAccountPanel({ el, openDialog, closeDialog = () => {}, notice = () => {}, menuButton, topMenu, fetch = globalThis.fetch, location = globalThis.location, confirmAction = message => globalThis.confirm(message), beforeSignOut = () => {}, beforeSwitch = beforeSignOut, beforeDeparture = async () => () => {}, beginAccountAction = async () => () => {}, dialogCurrent = () => true, ownerActions = {}, renameCharacter = null }) {
  let session = {}, departurePanel, deletionPanels = {}, deletionGenerations = {};
  const deletionBinding = value => JSON.stringify([value.accountId ?? value.account?.id, value.pickerId, value.characterId, value.memberId, value.ownerControls?.role, value.ownerControls?.shared]);
  const available = () => Boolean(session.account) || (session.signIn?.providers?.length ?? 0) > 0;
  const signedInName = () => Object.hasOwn(providerNames, session.account?.provider) ? providerNames[session.account.provider] : providersFor(session.account).map(provider => providerNames[provider]).join(' and ');
  function refreshMenu() {
    if (topMenu && session.account) topMenu.querySelector('.more-tools-menu').replaceChildren(rows({ compact: true }));
  }
  function syncCharacterName(name) {
    if (!session.multiPicker || !session.characterId || !Array.isArray(session.characters)) return;
    const target = session.characters.find(character => character.id === session.characterId);
    if (!target) return;
    const normalized = name || null;
    if ((target.runescapeName ?? null) === normalized) return;
    target.runescapeName = normalized;
    refreshMenu();
  }
  function setSession(value) {
    if (deletionBinding(session) !== deletionBinding(value)) { departurePanel = undefined; deletionPanels = {}; deletionGenerations = {}; }
    session = value;
    if (menuButton) menuButton.hidden = !available();
    if (topMenu) {
      topMenu.hidden = !session.account;
      topMenu.open = false;
      const name = signedInName();
      topMenu.querySelector('.account-provider').textContent = topMenu.dataset?.phoneAccountLabel || 'Account';
      topMenu.querySelector('summary').setAttribute('aria-label', name ? `Account · Signed in with ${name}` : 'Account');
      topMenu.querySelector('.more-tools-menu').replaceChildren(...(session.account ? [rows({ compact: true })] : []));
    }
  }
  const link = (text, href) => { const node = el('a', text, 'secondary-button'); node.href = href; return node; };
  function rows({ compact = false } = {}) {
    const content = el('div', undefined, compact ? 'account-menu-details' : 'account-details');
    const actions = el('div', undefined, compact ? 'account-menu-actions' : 'account-actions');
    if (session.account) {
      const providers = providersFor(session.account);
      const signedIn = signedInName();
      content.append(el('p', signedIn ? `Signed in with ${signedIn}` : 'Signed in', compact ? 'account-menu-status' : undefined));
      if (session.multiPicker) {
        if (session.characters) {
          content.append(el('h3', 'Characters'));
          const status = el('p', undefined, 'field-help'); status.setAttribute('role', 'alert');
          actions.append(actionButton('Characters and groups', async () => {
            try { await beforeSwitch(); location.assign('/characters'); }
            catch (failure) { status.textContent = failure.message; }
          }));
          for (const [index, character] of session.characters.entries()) {
            const current = character.id === session.characterId;
            const button = actionButton(`${characterLabel(character, index)}${current ? ' · Current' : ''}`, async () => {
              button.disabled = true;
              try { await beforeSwitch(); location.assign(character.href); }
              catch (failure) { status.textContent = failure.message; button.disabled = false; }
            });
            button.disabled = current || !character.available;
            button.setAttribute('aria-current', current ? 'true' : 'false');
            const row = el('div');
            if (current && renameCharacter?.canRename?.()) {
              const head = el('div', undefined, 'account-character-head');
              const rename = actionButton('Rename', () => openRenameDialog(character));
              rename.className = 'secondary-button account-rename-button';
              rename.setAttribute('aria-label', 'Rename current character');
              head.append(button, rename);
              row.append(head, el('p', `${characterDetails(character)}${character.available ? '' : ' · unavailable'}`, 'field-help'));
            } else {
              row.append(button, el('p', `${characterDetails(character)}${character.available ? '' : ' · unavailable'}`, 'field-help'));
            }
            content.append(row);
          }
          content.append(status);
          actions.append(actionButton('Add character', () => {
            const form = createCharacterForm({ el, accountId: session.accountId ?? session.account.id, fetch,
              onCreated: async character => { await beforeSwitch(); location.assign(character.href); } });
            openDialog('Add character', form);
          }));
        }
        actions.append(link('Past maps', '/past-maps'));
        if (session.ownerControls?.role) content.append(el('p', `Role: ${session.ownerControls.role}`, 'field-help'));
        const techIds = el('details', undefined, 'account-technical-ids');
        techIds.append(el('summary', 'Technical IDs'), el('p', `Account: ${session.accountId ?? session.account.id}`, 'field-help'), el('p', `Picker: ${session.pickerId}`, 'field-help'));
        content.append(techIds);
        if (isOwner()) for (const [label, action] of Object.entries(ownerActions)) actions.append(actionButton(label, action));
        if (isOwner()) actions.append(actionButton('Invite players', openInvites));
        if (session.characterId && session.ownerControls?.shared === false) actions.append(actionButton('Group ownership', () => openDialog('Group ownership', handoverControls({ el, fetch, characterId: session.characterId,
          scopeHeaders: { 'X-Picker-Id': session.pickerId, 'X-Character-Id': session.characterId }, onChanged: async () => { await beforeSwitch(); location.reload(); } }))));
        if (session.characterId && session.ownerControls?.shared === false) actions.append(actionButton('Leave or remove member', () => {
          departurePanel ??= departureControls({ el, fetch, characterId: session.characterId, beforeDeparture, beforeSwitch, location,
            scopeHeaders: { 'X-Picker-Id': session.pickerId, 'X-Character-Id': session.characterId } });
          openDialog('Leave or remove member', departurePanel);
        }));
        if (session.ownerControls) {
          for (const target of [...(session.characterId ? ['character'] : []), ...(isOwner() ? ['picker'] : []), 'account']) {
            const control = actionButton(`Delete ${target}`, () => deletionDialog(target));
            control.disabled = session.ownerControls.deletionPaused === true;
            if (control.disabled) control.title = 'The legacy shared picker needs operator recovery before deletion.';
            actions.append(control);
          }
          if (session.ownerControls.deletionPaused) content.append(el('p', 'The legacy shared picker needs operator recovery before deletion. Your maps and access are unchanged.', 'field-help'));
        }
      }
      if (!compact && providers.length > 1) content.append(el('p', `Linked sign-ins: ${providers.map(provider => providerNames[provider]).join(' and ')}.`, 'field-help'));
      for (const provider of session.signIn?.providers ?? []) {
        if (Object.hasOwn(providerNames, provider) && !providers.includes(provider)) actions.append(link(`Link ${providerNames[provider]} too`, `/auth/link/${provider}`));
      }
      const form = el('form'); form.method = 'post'; form.action = '/auth/signout';
      const signout = el('button', 'Sign out', 'secondary-button'); signout.type = 'submit'; form.append(signout); actions.append(form);
      const error = el('p', undefined, 'field-help'); error.setAttribute('role', 'alert'); error.hidden = true; form.append(error);
      form.addEventListener('submit', async event => {
        // A native form under no-referrer sends Origin: null. Fetch keeps the
        // same-origin POST check used by the rest of the picker intact.
        event.preventDefault();
        if (signout.disabled) return;
        signout.disabled = true; error.hidden = true;
        try {
          await beforeSignOut();
          const response = await fetch('/auth/signout', { method: 'POST', credentials: 'same-origin' });
          if (!response.ok) throw new Error('Sign out failed. Try again.');
          location.assign('/auth/signin');
        } catch {
          error.textContent = 'Sign out failed. Try again.'; error.hidden = false; signout.disabled = false;
          if (compact && topMenu) { topMenu.open = true; signout.focus(); }
        }
      });
      const everywhereError = el('p', undefined, 'field-help'); everywhereError.setAttribute('role', 'alert'); everywhereError.hidden = true;
      const everywhere = actionButton('Sign out everywhere', async () => {
        if (everywhere.disabled || !confirmAction('Sign out this login on every device and browser, including this one? Your characters and maps are kept. You can sign in again at any time.')) return;
        everywhere.disabled = true; everywhereError.hidden = true;
        try {
          await beforeSignOut();
          const response = await fetch('/auth/signout-everywhere', { method: 'POST', credentials: 'same-origin' });
          if (!response.ok) throw new Error('Sign out everywhere failed. Try again.');
          location.assign('/auth/signin');
        } catch {
          everywhereError.textContent = 'Sign out everywhere failed. Try again.'; everywhereError.hidden = false; everywhere.disabled = false;
          if (compact && topMenu) { topMenu.open = true; everywhere.focus(); }
        }
      });
      // Multi-picker logins only; single-picker account markup stays unchanged.
      if (session.multiPicker) actions.append(everywhere, everywhereError);
    } else {
      content.append(el('p', 'Using an invite link.', 'section-intro'));
      const unassigned = session.kind === 'invite' && !session.admin && !session.readOnly && !session.memberId;
      content.append(el('p', unassigned ? 'Ask the admin to choose a player for this invite before signing in' : 'Sign in to use this invitation with your account.', 'field-help'));
      if (!unassigned) for (const provider of session.signIn?.providers ?? []) if (Object.hasOwn(providerNames, provider)) actions.append(link(`Sign in with ${providerNames[provider]}`, `/auth/${provider}`));
    }
    content.append(actions);
    return content;
  }
  function actionButton(label, action) {
    const node = el('button', label, 'secondary-button'); node.type = 'button';
    node.addEventListener('click', action); return node;
  }
  function isOwner() { return session.multiPicker === true && session.ownerControls?.role === 'owner' && session.ownerControls.shared === false; }
  function openInvites() {
    if (!isOwner()) return;
    openDialog('Player invitations', ownerInviteControls({ el, fetch,
      scopeHeaders: { 'X-Picker-Id': session.pickerId, 'X-Character-Id': session.characterId } }));
  }
  function openRenameDialog(character) {
    if (!renameCharacter?.canRename?.()) return;
    if (topMenu) topMenu.open = false;
    const form = el('form', undefined, 'form-stack character-form');
    const label = el('label', 'RuneScape name'), input = el('input');
    input.type = 'text'; input.name = 'runescapeName'; input.maxLength = 12; input.autocomplete = 'off';
    input.value = renameCharacter.currentName?.() || character?.runescapeName || '';
    label.append(input);
    const help = el('p', 'Shown on your map, task list and character switcher.', 'field-help');
    const duplicate = el('label', undefined, 'invite-check'), acknowledge = el('input');
    acknowledge.type = 'checkbox'; duplicate.hidden = true;
    duplicate.append(acknowledge, el('span', 'Keep this RuneScape name on both characters in my login.'));
    const error = el('p', undefined, 'field-help'); error.setAttribute('role', 'alert'); error.hidden = true;
    const formActions = el('div', undefined, 'form-actions');
    const submit = el('button', 'Save name', 'primary-action'); submit.type = 'submit';
    let generation;
    const cancel = actionButton('Cancel', () => closeDialog(generation));
    formActions.append(submit, cancel);
    form.append(label, help, duplicate, error, formActions);
    input.addEventListener('input', () => {
      if (!duplicate.hidden) { acknowledge.checked = false; duplicate.hidden = true; }
      if (!error.hidden) error.hidden = true;
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (submit.disabled) return;
      const value = input.value.trim();
      if (!value) { error.textContent = 'Enter a RuneScape name (1–12 characters).'; error.hidden = false; return; }
      submit.disabled = input.disabled = acknowledge.disabled = true; error.hidden = true;
      try {
        await renameCharacter.save(value, { acknowledgeDuplicate: acknowledge.checked });
        syncCharacterName(value);
        if (dialogCurrent(generation)) closeDialog(generation);
        notice('Character name saved.');
      } catch (failure) {
        if (!dialogCurrent(generation)) return;
        if (failure?.code === 'DUPLICATE_CHARACTER_NAME') duplicate.hidden = false;
        error.textContent = failure?.message || 'Could not save character name.'; error.hidden = false;
        submit.disabled = input.disabled = acknowledge.disabled = false;
      }
    });
    generation = openDialog('Rename character', form);
  }
  function deletionDialog(target) {
    if (!session.multiPicker || !session.account || !session.ownerControls || session.ownerControls.deletionPaused) return;
    deletionPanels[target] ??= deletionControls({ el, fetch, kind: target, characterId: session.characterId, pickerId: session.pickerId,
      beforeDeparture, beforeSignOut, location, isCurrent: () => dialogCurrent(deletionGenerations[target]), generation: () => deletionGenerations[target],
      showReceipt: content => openDialog('Deletion complete', content) });
    deletionGenerations[target] = openDialog('Delete character, group or login', deletionPanels[target]);
  }
  const open = () => { if (available()) openDialog('Account', rows()); };
  return { setSession, available, rows, open, isOwner, openInvites, isMultiPicker: () => session.multiPicker === true, syncCharacterName, refreshMenu };
}
