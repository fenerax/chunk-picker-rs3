const el = (tag, text) => { const n = document.createElement(tag); if (text !== undefined) n.textContent = text; return n; };
const read = async route => { const r = await fetch(route, { credentials: 'same-origin', cache: 'no-store' }); const value = await r.json(); if (!r.ok) throw new Error(value.message); return value; };
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const formatAt = value => { const parsed = Date.parse(value); return Number.isFinite(parsed) ? new Date(parsed).toLocaleString() : String(value ?? ''); };

function resolveSavedId(registry, id) {
  if (!registry || typeof registry !== 'object') return id;
  const saved = registry.aliases?.[id];
  const raw = typeof saved === 'string' ? [saved] : Array.isArray(saved) ? [...saved] : [];
  const entries = registry.entries;
  const hasEntries = Boolean(entries && typeof entries === 'object' && !Array.isArray(entries));
  const hasEntry = key => hasEntries && Boolean(entries[key] && typeof entries[key] === 'object' && !Array.isArray(entries[key]));
  if (hasEntry(id)) raw.push(id);
  const unique = [...new Set(raw)];
  const matched = hasEntries ? unique.filter(hasEntry) : unique;
  return matched.length === 1 ? matched[0] : id;
}

export function memberCompletedTaskIds(member, state = {}) {
  const resolve = id => resolveSavedId(state?.identityRegistry, id);
  const ids = new Set();
  for (const id of member?.completedTasks ?? []) if (typeof id === 'string' && id) ids.add(resolve(id));
  for (const [id, status] of Object.entries(member?.taskStatus ?? {})) {
    if (status?.challengeCompleted === true && id) ids.add(resolve(id));
  }
  return [...ids];
}

export function indexSavedTasks(state = {}) {
  const resolve = id => resolveSavedId(state?.identityRegistry, id);
  const byId = new Map();
  for (const [id, entry] of Object.entries(state?.identityRegistry?.entries ?? {})) {
    if (entry && typeof entry === 'object' && typeof entry.label === 'string' && entry.label) byId.set(id, entry.label);
  }
  for (const task of state?.tasks ?? []) {
    if (!task?.id) continue;
    const label = task.label || task.title || task.text || task.name || task.id;
    byId.set(task.id, label);
    byId.set(resolve(task.id), label);
  }
  return byId;
}

export async function renderPastMaps(root, id) {
  root.replaceChildren();
  if (!id) {
    const { maps } = await read('/api/past-maps');
    if (!maps.length) root.append(el('p', 'No Past maps yet. Leaving or being removed from a group preserves a map here.'));
    for (const m of maps.slice().reverse()) {
      const row = el('article'), a = el('a', `${m.reason === 'removed' ? 'Removed from group' : m.reason === 'rejoined' ? 'Before joining another group' : 'Left group'} · ${formatAt(m.createdAt)}`); a.href = `/past-maps/${m.id}`;
      row.append(a, el('p', `${m.characterName || 'Unnamed character'} · read only`)); root.append(row);
    }
    return;
  }
  const { metadata, document: saved } = await read(`/api/past-maps/${id}`), state = saved.state;
  const taskLabels = indexSavedTasks(state);
  const download = el('a', 'Download saved map (JSON)'); download.href = `/api/past-maps/${id}/download`; download.download = `past-map-${id}.json`;
  const all = el('a', 'All Past maps'); all.href = '/past-maps';
  const actions = el('p'); actions.className = 'past-map-actions'; actions.append(download, el('span', ' · '), all);
  root.append(el('h2', `${metadata.reason === 'removed' ? 'Removed from group' : metadata.reason === 'rejoined' ? 'Before joining another group' : 'Left group'} · ${formatAt(metadata.createdAt)}`), el('p', `Frozen revision ${state.revision}. This saved copy cannot roll, edit or restore group access.`), actions);
  for (const member of state.members) {
    const unlocked = member.unlocked ?? [];
    const completedIds = memberCompletedTaskIds(member, state);
    const section = el('section'); section.append(el('h2', member.name), el('p', `${plural(unlocked.length, 'unlocked chunk')} · ${plural(completedIds.length, 'completed task')}${member.id === metadata.memberId ? ' · Your former slot' : ''}`));
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', `${member.name} saved chunk map`);
    const points = unlocked.map(chunkId => ({ id: chunkId, x: Math.floor(Number(chunkId) / 256), y: -(Number(chunkId) % 256) }));
    const xs = points.map(p => p.x), ys = points.map(p => p.y), minX = points.length ? Math.min(...xs) : 0, minY = points.length ? Math.min(...ys) : 0, maxX = Math.max(...xs, minX + 1), maxY = Math.max(...ys, minY + 1);
    svg.setAttribute('viewBox', `${minX - 1} ${minY - 1} ${maxX - minX + 3} ${maxY - minY + 3}`);
    for (const p of points) { const rect = document.createElementNS(svg.namespaceURI, 'rect'); rect.setAttribute('x', p.x); rect.setAttribute('y', p.y); rect.setAttribute('width', '.95'); rect.setAttribute('height', '.95'); const title = document.createElementNS(svg.namespaceURI, 'title'); title.textContent = `Chunk ${p.id}${member.notes?.[p.id] ? ': ' + member.notes[p.id] : ''}`; rect.append(title); svg.append(rect); }
    if (points.length) section.append(svg);
    const chunks = el('details'); chunks.append(el('summary', 'Saved chunks and notes'));
    for (const chunk of unlocked) chunks.append(el('p', `Chunk ${chunk}${member.notes?.[chunk] ? ' · ' + member.notes[chunk] : ''}`)); section.append(chunks);
    if (completedIds.length) {
      const completed = el('details'); completed.append(el('summary', `Completed tasks (${completedIds.length})`));
      for (const taskId of completedIds) completed.append(el('p', taskLabels.get(taskId) ?? taskId));
      section.append(completed);
    }
    if (member.journal) section.append(el('h3', 'Journal'), el('p', member.journal));
    const progress = el('details'); progress.append(el('summary', 'Saved progress, checks and settings'));
    const pre = el('pre', JSON.stringify(member, null, 2)); progress.append(pre); section.append(progress); root.append(section);
  }
  const rules = el('details'); rules.append(el('summary', 'Saved group rules, goals and definitions'), el('pre', JSON.stringify({ rules: state.rules, groupGoals: state.groupGoals, finishLine: state.finishLine, tasks: state.tasks }, null, 2))); root.append(rules);
  const history = el('details'); history.append(el('summary', `History · ${plural(state.history.length, 'event')} (latest 200 shown; download keeps all)`));
  for (const e of state.history.slice(-200).reverse()) history.append(el('p', `${formatAt(e.at)} · ${e.actor?.label || e.command?.memberId || 'Group'} · ${e.type}`)); root.append(history);
}
if (globalThis.document?.getElementById('past-maps')) void renderPastMaps(document.getElementById('past-maps'), location.pathname.split('/')[2]).catch(e => { document.getElementById('past-error').textContent = e.message; });
