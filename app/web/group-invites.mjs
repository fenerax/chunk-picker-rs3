async function request(url, body, fetcher = globalThis.fetch) {
  const response = await fetcher(url, { credentials: 'same-origin', cache: 'no-store', ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  const value = await response.json();
  if (!response.ok) throw new Error(value.message || 'The invitation request was refused.');
  return value;
}

function formatExpiry(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : ` · expires ${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;
}

export function ownerInviteControls({ el, fetch = globalThis.fetch, scopeHeaders = {}, clipboard = globalThis.navigator?.clipboard }) {
  const root = el('div', undefined, 'form-stack'), error = el('p'), rows = el('div'), secretBox = el('div', undefined, 'form-stack invite-secret'), output = el('input'), copy = el('button', 'Copy invitation link', 'secondary-button');
  error.setAttribute('role', 'alert'); output.readOnly = true; output.setAttribute('aria-label', 'Invitation link shown once'); secretBox.hidden = output.hidden = copy.hidden = true; copy.type = 'button';
  secretBox.append(output, copy);
  let shownInviteId = null;
  const scoped = (url, options) => fetch(url, { ...options, headers: { ...options.headers, ...scopeHeaders } });
  root.append(el('p', 'Reserve a vacant player seat for seven days. Copy and share the link yourself. Links are shown once; replacing a lost link revokes it.'), rows, secretBox, error);
  copy.addEventListener('click', async () => { try { await clipboard.writeText(output.value); copy.textContent = 'Copied'; } catch { error.textContent = 'Copy the selected link manually.'; output.select(); } });
  const button = (label, work) => { const b = el('button', label, 'secondary-button'); b.type = 'button'; b.addEventListener('click', async () => { b.disabled = true; error.textContent = ''; try { await work(); } catch (e) { error.textContent = e.message; } finally { b.disabled = false; } }); return b; };
  function clearShownLink() {
    shownInviteId = null;
    output.value = '';
    secretBox.hidden = output.hidden = copy.hidden = true;
    copy.textContent = 'Copy invitation link';
  }
  async function create(replaceId) {
    clearShownLink();
    const value = await request('/api/group-invites', replaceId ? { replaceId } : {}, scoped);
    shownInviteId = value.id ?? null;
    output.value = value.link;
    secretBox.hidden = output.hidden = copy.hidden = false;
    copy.textContent = 'Copy invitation link';
    await refresh();
  }
  async function refresh() {
    const value = await request('/api/group-invites', undefined, scoped); rows.replaceChildren();
    if (shownInviteId && !value.invites.some(i => i.id === shownInviteId && i.status === 'pending')) clearShownLink();
    if (!value.invites.length) rows.append(el('p', 'No invitations yet.'));
    for (const [n, i] of value.invites.entries()) {
      const row = el('div', undefined, i.status === 'revoked' ? 'invite-row is-revoked' : 'invite-row');
      const expiry = i.status === 'pending' ? formatExpiry(i.expiresAt) : '';
      row.append(el('p', `Invitation ${n + 1} · ${i.status}${i.joining ? ' · completing admission' : ''}${expiry}`));
      if (i.status === 'pending') {
        const actions = el('div', undefined, 'form-actions');
        const replace = button('Replace link', () => create(i.id));
        const revoke = el('button', 'Revoke', 'secondary-button'); revoke.type = 'button';
        revoke.addEventListener('click', () => {
          actions.hidden = true;
          error.textContent = '';
          const confirmation = el('div', undefined, 'form-stack invite-confirmation');
          confirmation.append(el('p', `Revoke Invitation ${n + 1}? Anyone with this link will no longer be able to join.`));
          const controls = el('div', undefined, 'form-actions');
          const cancel = el('button', 'Cancel', 'secondary-button'); cancel.type = 'button';
          const confirm = el('button', 'Confirm revoke', 'secondary-button'); confirm.type = 'button';
          cancel.addEventListener('click', () => { confirmation.remove(); actions.hidden = false; revoke.focus?.(); });
          confirm.addEventListener('click', async () => {
            confirm.disabled = cancel.disabled = true;
            error.textContent = '';
            try {
              await request('/api/group-invites', { revokeId: i.id }, scoped);
              if (!shownInviteId || shownInviteId === i.id) clearShownLink();
              await refresh();
            } catch (e) {
              error.textContent = e.message;
              confirm.disabled = cancel.disabled = false;
            }
          });
          controls.append(cancel, confirm);
          confirmation.append(controls);
          row.append(confirmation);
          cancel.focus?.();
        });
        actions.append(replace, revoke);
        row.append(actions);
      }
      rows.append(row);
    }
  }
  root.append(button('Create player invitation', () => create())); void refresh().catch(e => { error.textContent = e.message; }); return root;
}

export async function renderAcceptance({ root, error, el, fetch = globalThis.fetch, location = globalThis.location }) {
  const value = await request('/auth/group-invite/review', undefined, fetch);
  root.replaceChildren();
  if (value.invite.status !== 'pending') {
    if (value.canRecover) {
      root.append(el('p', value.invite.joining
        ? 'Your join is still finishing. Choose the button below to complete it and open your character.'
        : 'This invitation was already accepted by your character.'));
      const retry = el('button', 'Already joined · open character', 'signin-provider');
      retry.type = 'button'; retry.addEventListener('click', async () => { try { const joined = await request('/auth/group-invite/accept', { reviewToken: value.reviewToken, confirmed: true, characterId: value.invite.acceptingCharacterId }, fetch); location.assign(joined.character.href); } catch (e) { error.textContent = e.message; } }); root.append(retry);
    } else if (value.rejoinRequiresFreshInvite) {
      root.append(el('p', 'This invitation was previously accepted, and that character is no longer in this group. Rejoining requires a fresh invitation from the group owner.'));
    } else if (value.invite.status === 'accepted') {
      root.append(el('p', 'This invitation has already been used. Ask the group owner for a new invitation link.'));
    } else if (value.invite.status === 'expired') {
      root.append(el('p', 'This invitation has expired. Ask the group owner for a new invitation link.'));
    } else {
      root.append(el('p', `This invitation is ${value.invite.status}. Ask the group owner for a new invitation link.`));
    }
    return;
  }
  const playerCount = value.review?.playerCount ?? value.invite?.playerCount;
  const ownerName = value.review?.ownerName;
  const groupSummary = ownerName
    ? `Joining ${ownerName}’s group${Number.isFinite(playerCount) ? ` (${playerCount} ${playerCount === 1 ? 'player' : 'players'})` : ''}.`
    : Number.isFinite(playerCount) ? `Joining a group with ${playerCount} ${playerCount === 1 ? 'player' : 'players'}.` : '';
  if (groupSummary) root.append(el('p', groupSummary));
  root.append(el('p', 'Choose a character. Joining uses this group’s map and shared rules; personal progress, notes and checks are not copied.'));
  const form = el('form', undefined, 'invite-form'), select = el('select'), label = el('label', 'Character'), nameLabel = el('label', 'New character name (optional)'), name = el('input'); name.maxLength = 12; name.autocomplete = 'off';
  const option = (text, id) => { const n = el('option', text); n.value = id; return n; };
  select.append(option('New character', ''));
  for (const c of value.characters) {
    const n = option(`${c.runescapeName ?? 'Unnamed character'}${c.eligible ? '' : ' · unavailable'}`, c.id); n.disabled = !c.eligible; select.append(n);
    if (!c.eligible) root.append(el('p', `${c.runescapeName ?? 'Unnamed character'}: ${c.reason}`, 'signin-help'));
  }
  label.append(select); nameLabel.append(name);
  const consequence = el('p', '', 'signin-help');
  const duplicate = el('label', undefined, 'invite-check'), acknowledge = el('input'); acknowledge.type = 'checkbox'; duplicate.append(acknowledge, el('span', 'If this name is already used in my login, create a separate character.'));
  const update = () => {
    const selected = select.value ? value.characters.find(c => c.id === select.value) : null;
    nameLabel.hidden = Boolean(selected);
    duplicate.hidden = Boolean(selected);
    consequence.textContent = selected
      ? selected.sourceMode === 'group'
        ? 'A read-only copy of your current group map will be saved in Past maps. You will leave your current group (remaining members keep their map and history) and join this group’s map and rules with a fresh slot; your previous progress is not copied. Old group keys will be revoked.'
        : selected.rejoining || selected.sourceMode === 'solo'
          ? 'Your solo map will be frozen in Past maps, read-only and exportable. Moving uses the destination map and rules with a fresh slot; your solo progress is not copied. Old solo keys and pending invitations will be revoked.'
          : 'Your untouched onboarding solo will be retired and its pending invitations revoked. No gameplay progress is discarded.'
      : 'A new character joins directly. Your existing characters and maps stay available.';
  };
  select.addEventListener('change', update); update();
  const review = el('section'), heading = el('h2', 'Destination map and rules');
  const unlockedCount = value.review.unlocked.length;
  review.append(heading, el('p', `${unlockedCount} unlocked ${unlockedCount === 1 ? 'chunk' : 'chunks'}: ${value.review.unlocked.join(', ') || 'None'}. Starting chunk: ${value.review.startingChunk ?? 'Not selected'}.`), el('p', `Blacklisted chunks: ${value.review.blacklisted.join(', ') || 'None'}.`));
  const display = value => typeof value === 'boolean' ? value ? 'On' : 'Off' : String(value);
  const listRules = (title, rows) => {
    const details = el('details'), list = el('dl', undefined, 'invite-rule-list'); details.append(el('summary', title));
    for (const row of rows) list.append(el('dt', row.label), el('dd', display(row.value)));
    details.append(list); review.append(details);
  };
  listRules('Shared rules', value.review.ruleRows ?? Object.entries(value.review.rules).map(([label, value]) => ({ label, value })));
  const taskRows = value.review.taskRuleRows ?? Object.entries(value.review.taskRules).map(([label, value]) => ({ label, value }));
  if (taskRows.length) listRules('Map task rules', taskRows);
  else review.append(el('p', 'Default task rules apply.'));
  for (const [key, title] of [['sectionOverrides', 'Section access overrides'], ['areaOverrides', 'Area access overrides']]) {
    const rows = Object.entries(value.review[key] ?? {}).map(([label, value]) => ({ label, value }));
    if (rows.length) listRules(title, rows);
  }
  const confirmLabel = el('label', undefined, 'invite-check'), confirm = el('input'); confirm.type = 'checkbox'; confirm.required = true; confirmLabel.append(confirm, el('span', 'I reviewed the destination map, rules and source-map consequences.'));
  const submit = el('button', 'Join group', 'signin-provider'); submit.type = 'submit';
  form.append(label, nameLabel, consequence, review, duplicate, confirmLabel, submit); root.append(form);
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (!confirm.checked) return; submit.disabled = true; error.textContent = '';
    try {
      const joined = await request('/auth/group-invite/accept', { reviewToken: value.reviewToken, confirmed: true, ...(select.value ? { characterId: select.value } : { runescapeName: name.value, acknowledgeDuplicate: acknowledge.checked }) }, fetch);
      location.assign(joined.character.href);
    } catch (e) { error.textContent = e.message + ' Reopen this page to review the latest map before trying again.'; submit.disabled = false; }
  });
}
if (globalThis.document?.getElementById('group-invite')) {
  const el = (tag, text, css) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (css) node.className = css; return node; };
  const error = document.getElementById('invite-error');
  void renderAcceptance({ root: document.getElementById('group-invite'), error, el }).catch(e => { document.getElementById('group-invite').textContent = ''; error.textContent = e.message; });
}
