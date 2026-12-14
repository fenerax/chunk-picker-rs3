const $ = id => document.getElementById(id);
const ms = value => `${value.toFixed(2)} ms`;
function table(headers, rows) {
  const element = document.createElement('table'), head = element.createTHead().insertRow(), body = element.createTBody();
  for (const value of headers) { const cell = document.createElement('th'); cell.scope = 'col'; cell.textContent = value; head.append(cell); }
  for (const row of rows) { const line = body.insertRow(); for (const value of row) line.insertCell().textContent = String(value); }
  return element;
}
async function request(url, options) {
  const response = await fetch(url, options); if (!response.ok) throw new Error(`Request failed (${response.status}).`); return response.json();
}
function renderInteractions(period, rows) {
  const section = document.createElement('section'), heading = document.createElement('h3');
  heading.textContent = period === '24h' ? 'Last 24 hours' : 'Last 7 days';
  section.append(heading);
  const actions = rows.filter(row => row.interaction && row.count);
  // Rank by affected attempts first. Repeats can overlap any outcome.
  const problems = row => row.failed + row.overTarget + row.aborted;
  actions.sort((a, b) => problems(b) - problems(a) || b.repeated - a.repeated || b.count - a.count);
  const note = document.createElement('p');
  if (!actions.length) {
    note.textContent = 'No action reports yet. Players can turn reporting off in Settings.';
    section.append(note);
    return section;
  }
  const total = field => actions.reduce((sum, row) => sum + row[field], 0);
  const completed = total('completed');
  note.textContent = `${completed - total('overTarget')} of ${completed} completed actions took 500 ms or less. ${total('failed')} failed and ${total('aborted')} were interrupted.`;
  const searches = actions.find(row => row.action === 'client-ui-results');
  if (searches?.completed) note.textContent += ` ${searches.empty} of ${searches.completed} searches returned no matches.`;
  const wrap = document.createElement('div');
  wrap.className = 'table-wrap'; wrap.tabIndex = 0;
  wrap.setAttribute('role', 'region'); wrap.setAttribute('aria-label', 'Player actions · ' + heading.textContent);
  const metric = value => Math.round(value).toLocaleString() + ' ms';
  const report = table(['Action', 'Attempts', 'Over 500 ms', 'Failed', 'Interrupted', 'Retries / repeats', 'Median', '90th percentile', 'Slowest'],
    actions.map(row => [row.interaction, row.count,
      row.completed ? `${row.overTarget} / ${row.completed} (${Math.round(100 * row.overTarget / row.completed)}%)` : '—',
      row.failed, row.aborted, row.repeated, ...[row.p50, row.p90, row.max].map(value => row.completed ? metric(value) : '—')]));
  wrap.append(report);
  section.append(note, wrap);
  return section;
}
async function refresh() {
  try {
    const data = await request('/api/admin/live-timings'); $('windows').replaceChildren(); $('client-windows')?.replaceChildren();
    $('status').textContent = `${data.enabled ? 'Recording' : 'Disabled'} · ${data.writeFailures} persistence errors · Updated ${new Date().toLocaleTimeString()}`;
    for (const [window, rows] of Object.entries(data.windows)) {
      const serverRows = rows.filter(row => !row.action.startsWith('client-'));
      const clientRows = rows.filter(row => row.action.startsWith('client-') && !row.interaction);
      const panel = $(`interactions-${window}`);
      if (panel) {
        const previous = panel.querySelector('.table-wrap');
        const next = renderInteractions(window, rows);
        panel.replaceChildren(next);
        const wrap = next.querySelector('.table-wrap');
        if (wrap && previous) wrap.scrollLeft = previous.scrollLeft;
      }
      const title = document.createElement('h2'); title.textContent = window;
      const wrap = document.createElement('div'); wrap.className = 'table-wrap';
      wrap.append(table(['Action', 'Count', 'p50', 'p90', 'p99', 'Max', 'Cache hits', 'Coalesced', 'Calculator starts', 'WASM', 'Failed', 'Stage means'], serverRows.map(row => [row.action, row.count, ms(row.p50), ms(row.p90), ms(row.p99), ms(row.max), `${(row.cacheHitShare * 100).toFixed(1)}%`, row.coalesced, row.calculatorStarted, row.coldSolverHit ?? 0, row.failed, Object.entries(row.stages).map(([name, s]) => `${name}: ${ms(s.totalMs / (s.count || 1))}`).join('; ')])));
      $('windows').append(title, wrap);
      if ($('client-windows')) {
        const cTitle = document.createElement('h3'); cTitle.textContent = window;
        const cWrap = document.createElement('div'); cWrap.className = 'table-wrap';
        const visibleClient = clientRows.filter(row => row.count > 0);
        cWrap.append(table(['Metric', 'Count', 'p50', 'p90', 'p99', 'Max', 'Warm/cached', 'Stage means'], (visibleClient.length ? visibleClient : clientRows).map(row => [row.action.replace(/^client-/, ''), row.count, ms(row.p50), ms(row.p90), ms(row.p99), ms(row.max), `${(row.cacheHitShare * 100).toFixed(1)}%`, Object.entries(row.stages).map(([name, s]) => `${name}: ${ms(s.totalMs / (s.count || 1))}`).join('; ')])));
        $('client-windows').append(cTitle, cWrap);
      }
    }
    $('slowest').replaceChildren(table(['Action', 'Duration', 'Flags', 'Time'], data.slowest.map(event => [event.action, ms(event.durationMs), ['cached', 'coalesced', 'calculatorStarted', 'failed'].filter(key => event[key]).join(', ') || 'computed', new Date(event.time).toLocaleString()])));
    $('profile-status').textContent = data.profile.enabled === false ? 'Off on this server (an operator can turn it on)' : data.profile.starting ? 'Starting profiles…' : data.profile.active ? `Recording until ${new Date(data.profile.deadline).toLocaleTimeString()}` : data.profile.stopping ? 'Finishing profiles…' : `Off · ${data.profile.failures} profile errors`;
    $('start').disabled = data.profile.enabled === false || data.profile.active || data.profile.stopping; $('stop').disabled = !data.profile.active;
    $('profiles').replaceChildren();
    for (const file of data.profiles) { const li = document.createElement('li'), link = document.createElement('a'); link.href = `/api/admin/cpu-profiles?name=${encodeURIComponent(file.name)}`; link.textContent = `${file.name} (${file.bytes.toLocaleString()} bytes)`; li.append(link); $('profiles').append(li); }
  } catch (error) { $('status').textContent = error.message; }
}
async function profile(action) {
  try { await request('/api/admin/cpu-profiles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, seconds: Number($('seconds').value) }) }); await refresh(); }
  catch (error) { $('status').textContent = error.message; }
}
$('refresh').addEventListener('click', refresh); $('start').addEventListener('click', () => profile('start')); $('stop').addEventListener('click', () => profile('stop'));
await refresh(); setInterval(refresh, 10000);
