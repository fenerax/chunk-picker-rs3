// Feedback only: this never changes input availability or the command queue.
// A label appears after `delay`; from one second on it also counts elapsed
// seconds, repainting on each elapsed-second boundary. `health` returns the
// server's latest calculator status for this picker; while it reports a wake
// for the lane serving a calculation, that calculation (never a save) says so.
// It is read on every repaint.
export function createCalculationFeedback({ show, delay = 1000, setTimer = setTimeout, clearTimer = clearTimeout, now = () => Date.now(), health = () => undefined }) {
  const pending = new Set();
  let ticker;
  function parts(item) {
    const label = (item.lane && calculationStage(health(), item.lane)) || item.label, seconds = Math.floor((now() - item.started) / 1000);
    return { label, seconds, text: seconds >= 1 ? `${label} ${seconds}\u00a0s` : label };
  }
  function paint() {
    const item = [...pending].findLast(value => value.visible);
    if (item) {
      const current = parts(item);
      show(current.text, { label: current.label, seconds: current.seconds });
    } else {
      show('', { label: '', seconds: 0 });
    }
    if (ticker !== undefined) { clearTimer(ticker); ticker = undefined; }
    // The count changes exactly when the next whole second has elapsed.
    if (item) ticker = setTimer(() => { ticker = undefined; paint(); }, 1000 - Math.max(0, now() - item.started) % 1000);
  }
  return {
    // `path` selects the calculator lane serving the request; a save, or a
    // label without a path, never claims to wait on a wake.
    begin(label, { path } = {}) {
      if (!label) return () => {};
      const item = { label, lane: calculationLane(path), visible: false, started: now() };
      pending.add(item);
      const timer = setTimer(() => { if (pending.has(item)) { item.visible = true; paint(); } }, delay);
      return () => { clearTimer(timer); pending.delete(item); paint(); };
    },
    // Server state changed: show the new stage now rather than at the next tick.
    refresh() { if ([...pending].some(value => value.visible)) paint(); },
  };
}

export const WAKING_LABEL = 'Waking up the calculator…';
// Only the server knows whether a calculator is compiling for this picker.
// Previews and Sandbox checks always run on the advisory lane, which the
// server reports separately.
export const calculationStage = (health, lane = 'foreground') => (lane === 'advisory' ? health?.advisoryWaking
  : ['waking', 'starting'].includes(health?.status)) ? WAKING_LABEL : undefined;
// The calculator lane that always serves a request path, if one does. Chunk
// planning runs on whichever lane is free (a resident read on the foreground
// calculator, otherwise the advisory lane), so it never claims a wake.
export function calculationLane(path) {
  if (typeof path !== 'string' || path === '/api/command' || /^\/api\/chunk-planning(?:\?|$)/.test(path)) return undefined;
  return /^\/api\/(?:predict|sandbox\/evaluate)(?:\?|$)/.test(path) ? 'advisory' : 'foreground';
}

export function calculationLabel(path, payload, state, memberId, groupView) {
  const name = state?.members.find(owner => owner.id === (payload?.memberId ?? memberId))?.name ?? 'this player';
  if (/^\/api\/tasks(?:\?|$)/.test(path)) return groupView ? `Updating tasks for ${state?.members.length === 1 ? name : state?.members.length === 2 ? 'both players' : 'all players'}…` : `Updating tasks for ${name}…`;
  if (/^\/api\/predict(?:\?|$)/.test(path)) return `Calculating the chunk preview for ${name}…`;
  if (/^\/api\/chunk-planning(?:\?|$)/.test(path)) return `Calculating chunk tasks for ${name}…`;
  if (path === '/api/sandbox/evaluate') return 'Calculating Sandbox tasks…';
  if (path !== '/api/command') return '';
  if (['roll', 'random-start'].includes(payload?.type)) return `Calculating ${payload.count === 2 ? 'roll choices' : 'a roll'} for ${name}…`;
  if (['set-chunk', 'choose-start', 'unlock-selection', 'unlock-both', 'pick-for-me', 'unpick'].includes(payload?.type)) return `Saving ${name}’s chunk and updating the roll pool…`;
  if (['set-rule', 'set-task-rule', 'reset-task-rule', 'set-profile'].includes(payload?.type)) return 'Saving rules and updating the roll pool…';
  if (payload?.type === 'set-task-status') return `Saving task progress for ${name}…`;
  if (payload?.type === 'undo') return 'Undoing the change and updating the picker…';
  return 'Saving changes and updating the picker…';
}
