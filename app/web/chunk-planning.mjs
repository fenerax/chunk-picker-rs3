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
      const query = search.value.trim().toLowerCase(), filtered = rows.filter(row => !query || `${row.task?.label ?? ''} ${row.task?.category ?? ''} ${row.tier ?? ''} ${row.location ?? ''} ${row.evidence?.map(value => `${value.location} ${value.reason}`).join(' ') ?? ''}`.toLowerCase().includes(query));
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
    // A provisional row comes from an older or partial calculation, so it
    // names the task without claiming whether it is doable.
    const taskView = (row, result, index, provisional = false) => {
      const task = row.task, node = button('', async () => {
        assertCurrent(); const generation = context.dialogGeneration?.(), wasOpen = context.isDialogOpen?.();
        const refreshed = await ensureResult(); assertCurrent();
        if (generation !== undefined && context.dialogGeneration?.() !== generation || wasOpen && context.isDialogOpen?.() === false) return;
        const latest = refreshed.tasks?.find(value => value.id === task.id);
        if (!latest) throw new Error('This task is no longer in your current task list. Refresh Chunk Info.');
        showTask(latest);
      }, `linked-task ${provisional ? 'is-provisional' : task.status === 'available' ? 'is-doable' : 'is-blocked'}`);
      // The provisional and final rows share one key, so replaceView keeps
      // focus on this task when the current plan replaces the last-known one.
      if (node.dataset && task.id != null) node.dataset.viewKey = `chunk-task:${task.id}`;
      const picture = taskIcon(task, context);
      if (picture) { const img = el('img', undefined, 'task-icon'); img.src = picture; img.alt = ''; img.width = img.height = 22; img.loading = 'lazy'; node.append(img); }
      const text = el('span', undefined, 'linked-task-text');
      text.append(el('span', plain(task.label), 'linked-task-label'), el('span', provisional ? `${task.category} · checking…` : task.status === 'available' ? `${task.category} · doable now` : `${task.category} · ${plain(task.blockers?.[0]?.detail ?? task.status)}`, 'linked-task-meta'));
      node.append(text); node.setAttribute?.('aria-label', `${plain(task.label)}: ${provisional ? 'still checking' : task.status === 'available' ? 'doable now' : 'blocked'}. Open task details.`);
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
    // The map already counts this member's active tasks here, from the task
    // list the browser holds. Show those rows at once, marked as updating,
    // while the chunk's full planning is still on its way.
    const knownMapRows = () => {
      const result = context.result?.();
      if (!Array.isArray(result?.tasks) || result.memberId !== undefined && result.memberId !== snapshot.memberId) return;
      const ids = new Set((context.mapTasksAt?.(snapshot.chunkId) ?? []).filter(entry => entry.memberIds?.includes(snapshot.memberId))
        .map(entry => entry.taskIdByMember?.[snapshot.memberId]));
      const rows = ids.size ? result.tasks.filter(task => ids.has(task.id)).map(task => ({ task })) : [];
      return rows.length ? { format: 'chunk-planning-v1', rows, clueLocations: [] } : undefined;
    };
    // Last-known rows only: no counts, filters or empty states until the
    // current plan arrives, because those would describe an older save.
    // At most one page (as the paged view) is built before the plan request.
    const PROVISIONAL_LIMIT = 60;
    const provisionalRows = (rows, result, index) => {
      const list = el('div', undefined, 'info-list');
      list.append(...rows.slice(0, PROVISIONAL_LIMIT).map(row => taskView(row, result, index, true)));
      if (rows.length > PROVISIONAL_LIMIT) list.append(note('More rows appear with the current plan.'));
      return list;
    };
    function derivedSection(title, category, build, provisional, preview) {
      const body = el('div', undefined, 'form-stack'), section = details(title, body); section.className = 'chunk-section'; let loaded = false, loading = false;
      const load = async () => {
        if (loaded || loading) return; loading = true;
        const key = JSON.stringify([snapshot.memberId, snapshot.chunkId]), token = context.viewCache?.token();
        const remembered = context.viewCache?.peek('planning', key, snapshot.revision), known = remembered ? undefined : provisional?.();
        const cached = remembered ?? (known && { value: known });
        const hint = note(remembered ? 'Updating… · Last known chunk tasks' : known ? 'Updating… · Tasks on the map here' : 'Loading tasks for this chunk…');
        hint.setAttribute('role', 'status'); hint.setAttribute('aria-live', 'polite');
        body.replaceChildren(hint);
        const compactIndex = result => ({ canonical: String, byLocation: new Map([[snapshot.chunkId, new Map(result.rows.map(row => [row.task.id, row]))]]), clueLocations: new Map([[snapshot.chunkId, result.clueLocations]]) });
        // Start (or join) the current plan request before building any
        // provisional rows, so showing them never delays the calculation.
        let request;
        try { request = Promise.resolve(context.ensurePlanningResult ? context.ensurePlanningResult(snapshot.chunkId) : ensureResult()); }
        catch (error) { request = Promise.reject(error); }
        request.catch(() => {});
        try {
          if (cached) body.append(preview(cached.value, compactIndex(cached.value)));
          const result = await request;
          if (!current() || section.isConnected === false || context.viewCache && !context.viewCache.current(token)) return;
          if (result.stateRevision != null && result.stateRevision !== snapshot.revision && !sameTasks(result.stateRevision)) throw new Error('Your task list changed. Reopen Chunk Info to refresh this location.');
          const index = result.format === 'chunk-planning-v1'
            ? compactIndex(result)
            : await indexForView(result, current);
          if (!current() || section.isConnected === false || context.viewCache && !context.viewCache.current(token)) return;
          if (result.format === 'chunk-planning-v1') context.viewCache?.remember('planning', key, context.state().revision, result);
          replaceView(body, () => body.replaceChildren(note('Tasks that use something in this chunk.'), build(result, index)));
          loaded = true;
        } catch (error) { if (current()) body.replaceChildren(note(error.message, 'error'), button('Retry chunk tasks', load)); }
        finally { loading = false; }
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
    }, undefined, (result, index) => {
      const node = el('div', undefined, 'form-stack'), declarations = index.clueLocations.get(snapshot.chunkId) ?? [], rows = [...(index.byLocation.get(snapshot.chunkId)?.values() ?? [])].filter(row => row.task.record?.ClueTier);
      const shownPlaces = declarations.slice(0, PROVISIONAL_LIMIT);
      const shownRows = rows.slice(0, Math.max(0, PROVISIONAL_LIMIT - shownPlaces.length));
      const truncated = declarations.length > shownPlaces.length || rows.length > shownRows.length;
      if (shownPlaces.length) {
        const places = el('div', undefined, 'info-list');
        places.append(...shownPlaces.map(declaration => el('div', `${plain(declaration.tier)} · ${plain(locationName(declaration.location))}`, 'info-row')));
        node.append(el('h3', 'Clue locations'), places);
      }
      if (shownRows.length) node.append(el('h3', 'Clue steps'), provisionalRows(shownRows, result, index));
      if (truncated) node.append(note('More rows appear with the current plan.'));
      return node;
    }), derivedSection('Possible Tasks', 'challenges', (result, index) => {
      const rows = [...(index.byLocation.get(snapshot.chunkId)?.values() ?? [])].sort((a, b) => Number(b.task.status === 'available') - Number(a.task.status === 'available'));
      // "Highest level": per skill, only the top doable task this chunk supports (a level-50
      // Woodcutting task makes the lower ones redundant); doable non-skill tasks stay as they are.
      const top = new Map();
      for (const row of rows) if (row.task.status === 'available' && SKILLS.has(row.task.category) && Number.isFinite(Number(row.task.level))) {
        const best = top.get(row.task.category);
        if (!best || Number(row.task.level) > Number(best.task.level)) top.set(row.task.category, row);
      }
      const highest = row => row.task.status === 'available' && (SKILLS.has(row.task.category) ? top.get(row.task.category) === row : true);
      // "On the map": exactly the tasks the map badge counts here, from the same count pass.
      const onMap = context.mapTasksAt?.(snapshot.chunkId) ?? [], mine = onMap.filter(entry => entry.memberIds.includes(snapshot.memberId));
      const own = new Set(mine.map(entry => entry.taskIdByMember[snapshot.memberId])), others = onMap.length - mine.length;
      const otherNames = [...new Set(onMap.filter(entry => !entry.memberIds.includes(snapshot.memberId)).flatMap(entry => entry.memberIds))]
        .map(id => plain(context.state().members.find(member => member.id === id)?.name ?? 'another player'));
      const partner = otherNames.length === 1 ? otherNames[0] : 'other players';
      const filters = [['highest', 'Highest level', highest], ['doable', 'Doable', row => row.task.status === 'available'],
        ['blocked', 'Blocked', row => row.task.status !== 'available'], ['all', 'All', () => true]];
      if (onMap.length) filters.unshift(['map', 'On the map', row => own.has(row.task.id)]);
      // "If unlocked": the new tasks this member would have to do after unlocking this chunk (shared Preview prediction).
      const unlockable = context.unlockable?.(snapshot.chunkId) === true && typeof context.predictUnlock === 'function';
      if (unlockable) filters.push(['unlock', 'If unlocked', null]);
      const node = el('div', undefined, 'form-stack'), bar = el('div', undefined, 'task-filter-bar'), list = el('div'), chips = new Map();
      bar.setAttribute('role', 'group'); bar.setAttribute('aria-label', 'Which tasks to show');
      const show = (key, remember = true) => {
        if (remember) taskFilter = key;
        for (const [chip, id] of chips) {
          chip.setAttribute('aria-pressed', String(id === key));
          if (chip.dataset) chip.dataset.viewFallback = id === key ? 'true' : '';
        }
        if (key === 'unlock') { list.replaceChildren(unlockList()); return; }
        const shown = rows.filter(filters.find(([id]) => id === key)[2]);
        list.replaceChildren(shown.length ? paged(shown, row => taskView(row, result, index), 'tasks')
          : note(key === 'highest' ? 'Nothing doable uses this chunk yet. Try Blocked or All.'
            : key === 'map' ? `The map's tasks here all belong to ${partner}.` : 'No tasks in this view.'));
      };
      let unlockChip;
      for (const [key, label, test] of filters) { const chip = button(test ? `${label} ${rows.filter(test).length}` : label, () => show(key), `filter-chip${key === 'unlock' ? ' filter-chip-unlock' : ''}`); chips.set(chip, key); bar.append(chip); if (key === 'unlock') unlockChip = chip; }
      // Per skill, the highest new task covers the lower ones (as in Highest level); other new tasks all count.
      const splitNew = added => {
        const best = new Map(), ranked = task => SKILLS.has(task.category) && Number.isFinite(Number(task.level));
        for (const task of added) if (ranked(task)) { const top = best.get(task.category); if (!top || Number(task.level) > Number(top.level)) best.set(task.category, task); }
        const required = added.filter(task => !ranked(task) || best.get(task.category) === task);
        return { required, lower: added.filter(task => !required.includes(task)) };
      };
      function unlockList() {
        const box = el('div', undefined, 'form-stack');
        box.append(note('Working out what unlocking this chunk would add…'));
        context.predictUnlock(snapshot.chunkId).then(value => {
          if (!current() || box.isConnected === false) return;
          const added = value.delta?.tasksAdded ?? [], { required, lower } = splitNew(added);
          if (unlockChip) unlockChip.textContent = `If unlocked ${required.length}`;
          if (!added.length) { box.replaceChildren(note('Unlocking this chunk would not add any new tasks.')); return; }
          box.replaceChildren(note('New tasks if this chunk were unlocked.'), paged(required, predictedView, 'new tasks'));
          if (lower.length) box.append(details(`Lower-level tasks in the same skills (${lower.length})`, paged(lower, predictedView, 'lower tasks')));
        }).catch(error => { if (current()) box.replaceChildren(note(error.message || String(error), 'error')); });
        return box;
      }
      if (onMap.length) node.append(note(others
        ? `The map number here (${onMap.length}) counts the group's active tasks: ${own.size} yours and ${others} for ${partner}, with the default Active Tasks filters. The other views list only your tasks, including ones the map leaves out, such as backlogged, completed or blocked tasks.`
        : `The map number here (${onMap.length}) counts your active tasks that use this chunk, with the default Active Tasks filters. The other views also list tasks the map leaves out, such as backlogged, completed or blocked tasks.`));
      node.append(bar, list);
      // A view this chunk lacks falls back for now without forgetting the player's choice.
      if (filters.some(([id]) => id === taskFilter)) show(taskFilter); else show('highest', false);
      return node;
    }, knownMapRows, (result, index) => provisionalRows([...(index.byLocation.get(snapshot.chunkId)?.values() ?? [])], result, index))); return container;
  }
  return { render, prime: indexFor };
}
