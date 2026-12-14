import { replaceView } from './browser-state.mjs';
import { baseLocationId, buildChunkPlanningIndex, buildChunkPlanningIndexIncremental } from '../tasks/chunk-planning-index.mjs';
import { taskIcon } from './browser-task-icons.mjs';
export { baseLocationId, buildChunkPlanningIndex, buildChunkPlanningIndexIncremental };
const values = value => value == null ? [] : Array.isArray(value) ? value : [value];

// The last view picked sticks across chunks; 'map' (what the badge counts) opens first where it applies.
let taskFilter = 'map';
const SKILLS = new Set(['Agility', 'Archaeology', 'Attack', 'Constitution', 'Construction', 'Cooking', 'Crafting', 'Defence', 'Divination', 'Dungeoneering', 'Farming', 'Firemaking', 'Fishing', 'Fletching', 'Herblore', 'Hunter', 'Invention', 'Magic', 'Mining', 'Necromancy', 'Prayer', 'Ranged', 'Runecrafting', 'Slayer', 'Smithing', 'Strength', 'Summoning', 'Thieving', 'Woodcutting']);
export function createChunkPlanning(context) {
  const { el, button, details, list, showTask, ensureResult } = context;
  const indexes = new WeakMap();
  const plain = value => context.plain(String(value ?? ''));
  const note = (value, cls = 'info-meta') => el('p', plain(value), cls);
  const advanced = () => context.canWrite?.() !== false && context.preferences?.()?.advanced === true;
  const locationName = id => {
    const name = world()?.areas?.get(id)?.name ?? world()?.chunks?.get(baseLocationId(id))?.name;
    return name ? `${name}${/^\d+-\d+$/.test(id) ? ` · Section ${String(id).split('-').at(-1)}` : ''}` : id;
  };
  const defs = () => context.definitions?.() ?? context.getDefinitions?.() ?? {};
  const world = () => context.world?.();
  const indexFor = result => {
    // Preference saves only replace the result wrapper; its tasks stay identical.
    const source = result.tasks ?? result, definitions = defs(), currentWorld = world(), cached = indexes.get(source);
    if (cached?.definitions === definitions && cached.world === currentWorld) return cached.index;
    const index = buildChunkPlanningIndex(definitions, result, currentWorld);
    indexes.set(source, { definitions, world: currentWorld, index }); return index;
  };
  const indexForView = async (result, isCurrent) => {
    const source = result.tasks ?? result, definitions = defs(), currentWorld = world(), cached = indexes.get(source);
    if (cached?.definitions === definitions && cached.world === currentWorld) return cached.index;
    const index = await buildChunkPlanningIndexIncremental(definitions, result, currentWorld, isCurrent);
    if (!isCurrent()) throw new Error('The viewed chunk changed while loading location evidence.');
    indexes.set(source, { definitions, world: currentWorld, index }); return index;
  };
  function accessText(location, result, index) {
    const id = index.canonical(location), access = result.access ?? {};
    const accessible = /^\d+-\d+$/.test(id) ? values(access.sections).includes(id) : /^\d+$/.test(id) ? values(access.bases).includes(id) : values(access.areas).includes(id);
    return accessible ? 'Reachable with your current chunks' : 'Not confirmed reachable with your current chunks';
  }
  function paged(rows, renderRow, label) {
    const container = el('div', undefined, 'info-list'), search = el('input'), count = note(''), body = el('div');
    search.type = 'search'; search.placeholder = `Filter ${label}`; search.setAttribute('aria-label', `Filter ${label}`); count.setAttribute('aria-live', 'polite');
    let limit = 60;
    const more = button('Show more', () => { limit += 60; render(); }, 'wide-button');
    const render = () => {
      const query = search.value.trim().toLowerCase(), filtered = rows.filter(row => !query || `${row.task?.label ?? row.label ?? ''} ${row.task?.category ?? row.category ?? ''} ${row.tier ?? ''} ${row.location ?? ''} ${row.evidence?.map(value => `${value.location} ${value.reason}`).join(' ') ?? ''}`.toLowerCase().includes(query));
      body.replaceChildren(...filtered.slice(0, limit).map(renderRow)); count.textContent = `${Math.min(limit, filtered.length)} shown · ${filtered.length} matching · ${rows.length} total ${label}`;
      more.hidden = filtered.length <= limit; more.textContent = `Show 60 more (${Math.max(0, filtered.length - limit)} remaining)`;
      if (!filtered.length) body.append(note(query ? 'No matches. Try another filter.' : `No ${label} listed for this location.`, 'info-empty'));
    };
    search.addEventListener('input', () => { limit = 60; render(); }); container.append(search, count, body, more); render(); return container;
  }
  function render(chunkId) {
    const snapshot = { memberId: context.memberId(), revision: context.state().revision, chunkId: String(chunkId) }, container = el('div', undefined, 'chunk-content-list');
    // Note and colour saves keep task inputs, so they leave this panel's tasks current.
    const sameTasks = revision => revision === context.state().revision || !!context.compatibleTaskRevision?.(revision);
    const current = () => context.memberId() === snapshot.memberId && sameTasks(snapshot.revision)
      && context.state().members.some(member => member.id === snapshot.memberId) && String(context.selectedChunkId()) === snapshot.chunkId
      && context.isChunkOpen?.() !== false;
    const assertCurrent = () => { if (!current()) throw new Error('The player, save or viewed chunk changed. Reopen Chunk Info before viewing this task.'); };
    // Compact rows: what the task is and whether it is doable now; the full evidence lives in the task view.
    // A bucket or water source can support a diary step that must be done
    // elsewhere. Keep that evidence searchable without calling it a local goal.
    const elsewhere = row => !row.evidence.some(item => item.reason === 'Declared location requirement' || item.reason === 'Current engine location evidence')
      && (row.hasChunkRequirement || row.task.record?.Chunks?.length);
    const taskView = (row, result, index) => {
      const task = row.task, node = button('', async () => {
        assertCurrent(); const generation = context.dialogGeneration?.(), wasOpen = context.isDialogOpen?.();
        const refreshed = await ensureResult(); assertCurrent();
        if (generation !== undefined && context.dialogGeneration?.() !== generation || wasOpen && context.isDialogOpen?.() === false) return;
        const latest = refreshed.tasks?.find(value => value.id === task.id);
        if (!latest) throw new Error('This task is no longer in your current task list. Refresh Chunk Info.');
        showTask(latest);
      }, `linked-task ${task.status === 'available' ? 'is-doable' : 'is-blocked'}`);
      const picture = taskIcon(task, context);
      if (picture) { const img = el('img', undefined, 'task-icon'); img.src = picture; img.alt = ''; img.width = img.height = 22; img.loading = 'lazy'; node.append(img); }
      const text = el('span', undefined, 'linked-task-text');
      const done = context.taskCompleted?.(task, result) ?? (task.challengeSatisfied || task.personalCompleted);
      const status = done ? 'completed' : task.status === 'available' ? 'doable now' : plain(task.blockers?.[0]?.detail ?? task.status);
      const detail = elsewhere(row) ? `Supplies for another chunk · ${status}` : status;
      text.append(el('span', plain(task.label), 'linked-task-label'), el('span', `${task.category} · ${detail}`, 'linked-task-meta'));
      node.append(text); node.setAttribute?.('aria-label', `${plain(task.label)}: ${detail}. Open task details.`);
      return node;
    };
    // A predicted task is not in the current calculation yet, so it is shown, not opened.
    const predictedView = task => {
      const node = el('div', undefined, 'linked-task is-predicted');
      const picture = taskIcon(task, context);
      if (picture) { const img = el('img', undefined, 'task-icon'); img.src = picture; img.alt = ''; img.width = img.height = 22; img.loading = 'lazy'; node.append(img); }
      const text = el('span', undefined, 'linked-task-text');
      const level = Number.isFinite(Number(task.level)) && Number(task.level) > 1 ? ` · level ${task.level}` : '';
      text.append(el('span', plain(task.label), 'linked-task-label'), el('span', `${task.category}${level} · new if unlocked`, 'linked-task-meta'));
      node.append(text); return node;
    };
    function derivedSection(title, category, build) {
      const body = el('div', undefined, 'form-stack'), section = details(title, body); section.className = 'chunk-section'; let loaded = false, loading = false;
      const load = async (retry = false) => {
        if (loaded || loading) return; loading = true;
        const interaction = context.beginPlanning?.(retry);
        const visible = () => section.open && section.isConnected !== false && current();
        const key = JSON.stringify([snapshot.memberId, snapshot.chunkId]), token = context.viewCache?.token();
        const cached = !retry && context.viewCache?.peek('planning', key, snapshot.revision);
        const hint = note(cached ? 'Updating… · Last known chunk tasks' : 'Loading tasks for this chunk…');
        hint.setAttribute('role', 'status'); hint.setAttribute('aria-live', 'polite');
        body.replaceChildren(hint);
        const compactIndex = result => ({ canonical: String, byLocation: new Map([[snapshot.chunkId, new Map(result.rows.map(row => [row.task.id, row]))]]), clueLocations: new Map([[snapshot.chunkId, result.clueLocations]]) });
        try {
          if (cached) body.append(build(cached.value, compactIndex(cached.value), true));
          const result = await (context.ensurePlanningResult ? context.ensurePlanningResult(snapshot.chunkId, { retry }) : ensureResult());
          if (!current() || section.isConnected === false || context.viewCache && !context.viewCache.current(token)) return;
          if (result.stateRevision != null && result.stateRevision !== snapshot.revision && !sameTasks(result.stateRevision)) throw new Error('Your task list changed. Reopen Chunk Info to refresh this location.');
          const index = result.format === 'chunk-planning-v1'
            ? compactIndex(result)
            : await indexForView(result, current);
          if (!current() || section.isConnected === false || context.viewCache && !context.viewCache.current(token)) return;
          if (!cached || category === 'challenges' && context.unlockable?.(snapshot.chunkId) || JSON.stringify(cached.value) !== JSON.stringify(result)) replaceView(body, () => body.replaceChildren(note('Tasks that use something in this chunk.'), build(result, index)));
          else hint.textContent = 'Tasks that use something in this chunk.';
          if (result.format === 'chunk-planning-v1') context.viewCache?.remember('planning', key, context.state().revision, result);
          loaded = true;
          interaction?.paint(visible);
        } catch (error) {
          interaction?.finish(visible() && error.name !== 'AbortError' ? 'failed' : 'interrupted');
          if (current()) body.replaceChildren(note(error.message, 'error'), button('Retry chunk tasks', () => load(true)));
        } finally { if (!loaded) interaction?.finish('interrupted'); loading = false; }
      };
      section.addEventListener('toggle', () => { if (section.open) void load(); });
      section.open = context.preferences?.().defaultChunkinfo === category; return section;
    }
    container.append(derivedSection('Clues', 'clues', (result, index) => {
      const node = el('div', undefined, 'form-stack'), declarations = index.clueLocations.get(snapshot.chunkId) ?? [], rows = [...(index.byLocation.get(snapshot.chunkId)?.values() ?? [])].filter(row => row.task.record?.ClueTier);
      node.append(note('The clue list shows locations recorded for this chunk. It does not check which clues you own or whether you can finish the whole scroll.'), el('h3', 'Clue locations'), paged(declarations, declaration => {
        const row = el('div', undefined, 'info-row'); row.append(el('strong', `${plain(declaration.tier)} · ${plain(locationName(declaration.location))}`), note(accessText(declaration.location, result, index)));
        if (advanced()) row.append(note(`Location ID: ${declaration.location} · Reference marker: ${typeof declaration.marker === 'boolean' ? String(declaration.marker) : 'unknown'}`));
        return row;
      }, 'clue locations'), el('h3', 'Clue steps'), paged(rows, row => taskView(row, result, index), 'clue steps')); return node;
    }), derivedSection('Possible Tasks', 'challenges', (result, index, stale = false) => {
      const rows = [...(index.byLocation.get(snapshot.chunkId)?.values() ?? [])].sort((a, b) => Number(b.task.status === 'available') - Number(a.task.status === 'available'));
      // "Highest level": per skill, only the top doable task this chunk supports (a level-50
      // Woodcutting task makes the lower ones redundant); doable non-skill tasks stay as they are.
      const top = new Map();
      const doable = row => !elsewhere(row) && row.task.status === 'available';
      for (const row of rows) if (doable(row) && SKILLS.has(row.task.category) && Number.isFinite(Number(row.task.level))) {
        const best = top.get(row.task.category);
        if (!best || Number(row.task.level) > Number(best.task.level)) top.set(row.task.category, row);
      }
      const highest = row => doable(row) && (SKILLS.has(row.task.category) ? top.get(row.task.category) === row : true);
      // "On the map": exactly the tasks the map badge counts here, from the same count pass.
      const onMap = context.mapTasksAt?.(snapshot.chunkId) ?? [], mine = onMap.filter(entry => entry.memberIds.includes(snapshot.memberId));
      const own = new Set(mine.map(entry => entry.taskIdByMember[snapshot.memberId])), others = onMap.length - mine.length;
      const otherNames = [...new Set(onMap.filter(entry => !entry.memberIds.includes(snapshot.memberId)).flatMap(entry => entry.memberIds))]
        .map(id => plain(context.state().members.find(member => member.id === id)?.name ?? 'another player'));
      const partner = otherNames.length === 1 ? otherNames[0] : 'other players';
      const filters = [['highest', 'Highest level', highest], ['doable', 'Doable', doable],
        ['blocked', 'Blocked', row => !elsewhere(row) && row.task.status !== 'available'], ['all', 'All', () => true]];
      if (onMap.length) filters.unshift(['map', 'On the map', row => own.has(row.task.id)]);
      // "If unlocked": the new tasks this member would have to do after unlocking this chunk (shared Preview prediction).
      const unlockable = !stale && context.unlockable?.(snapshot.chunkId) === true && typeof context.predictUnlock === 'function';
      if (unlockable) filters.unshift(['unlock', 'If unlocked', null]);
      const node = el('div', undefined, 'form-stack'), bar = el('div', undefined, 'task-filter-bar'), list = el('div'), chips = new Map();
      bar.setAttribute('role', 'group'); bar.setAttribute('aria-label', 'Which tasks to show');
      const show = (key, remember = true) => {
        if (key === 'unlock') list.replaceChildren(unlockList());
        else {
          const shown = rows.filter(filters.find(([id]) => id === key)[2]);
          list.replaceChildren(shown.length ? paged(shown, row => taskView(row, result, index), 'tasks')
            : note(key === 'highest' ? 'Nothing doable uses this chunk yet. Try Blocked or All.'
              : key === 'map' ? `The map's tasks here all belong to ${partner}.` : 'No tasks in this view.'));
          if (remember) taskFilter = key;
        }
        for (const [chip, id] of chips) chip.setAttribute('aria-pressed', String(id === key));
      };
      let unlockChip;
      for (const [key, label, test] of filters) { const chip = button(test ? `${label} ${rows.filter(test).length}` : label, () => show(key), `filter-chip${key === 'unlock' ? ' filter-chip-unlock' : ''}`); chips.set(chip, key); bar.append(chip); if (key === 'unlock') unlockChip = chip; }
      function unlockList() {
        const box = el('div', undefined, 'form-stack');
        box.append(note('Working out what unlocking this chunk would add…'));
        context.predictUnlock(snapshot.chunkId).then(value => {
          if (!current() || box.isConnected === false) return;
          if (value.memberId != null && value.memberId !== snapshot.memberId || value.stateRevision != null && !sameTasks(value.stateRevision)) {
            box.replaceChildren(note('The map changed. Reopen this chunk to refresh.')); return;
          }
          const active = value.delta.activeTasksAdded, added = active ?? value.delta.tasksAdded;
          const removed = value.delta.activeTasksRemoved ?? [];
          unlockChip.textContent = `If unlocked ${added.length}`;
          const title = active ? 'New active tasks' : 'New possible tasks';
          box.replaceChildren(note(added.length ? title : `No ${title.toLowerCase()}.`));
          if (added.length) box.append(paged(added, predictedView, 'new tasks'));
          if (removed.length) box.append(details(`Leaving Active Tasks (${removed.length})`, context.list(removed.map(task => plain(task.label)))));
        }).catch(error => { if (current()) box.replaceChildren(note(error.message || String(error), 'error'), button('Retry preview', () => show('unlock'))); });
        return box;
      }
      if (onMap.length) node.append(note(others
        ? `The map number here (${onMap.length}) counts the group's active tasks: ${own.size} yours and ${others} for ${partner}, with the default Active Tasks filters. The other views list only your tasks, including ones the map leaves out, such as backlogged, completed or blocked tasks.`
        : `The map number here (${onMap.length}) counts your active tasks that use this chunk, with the default Active Tasks filters. The other views also list tasks the map leaves out, such as backlogged, completed or blocked tasks.`));
      node.append(bar, list);
      // A view this chunk lacks falls back for now without forgetting the player's choice.
      if (unlockable) show('unlock', false);
      else if (filters.some(([id]) => id === taskFilter)) show(taskFilter); else show('highest', false);
      return node;
    })); return container;
  }
  return { render, prime: indexFor };
}
