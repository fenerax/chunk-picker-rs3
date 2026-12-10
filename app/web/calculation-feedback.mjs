// Feedback only: this never changes input availability or the command queue.
// A label appears after `delay`; from one second on it also counts elapsed
// seconds. `health` returns the server's latest calculator status for this
// picker; while it reports a wake, calculations (not saves) say so. It is read
// on every repaint.
export function createCalculationFeedback({ show, delay = 1000, setTimer = setTimeout, clearTimer = clearTimeout, now = () => Date.now(), health = () => undefined }) {
  const pending = new Set();
  let ticker;
  function text(item) {
    const label = (item.waking && calculationStage(health())) || item.label, seconds = Math.floor((now() - item.started) / 1000);
    return seconds >= 1 ? `${label} ${seconds}\u00a0s` : label;
  }
  function paint() {
    const item = [...pending].findLast(value => value.visible);
    show(item ? text(item) : '');
    if (item && ticker === undefined) ticker = setTimer(() => { ticker = undefined; paint(); }, 1000);
    else if (!item && ticker !== undefined) { clearTimer(ticker); ticker = undefined; }
  }
  return {
    begin(label, { waking = true } = {}) {
      if (!label) return () => {};
      const item = { label, waking, visible: false, started: now() };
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
export const calculationStage = health => ['waking', 'starting'].includes(health?.status) ? WAKING_LABEL : undefined;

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
