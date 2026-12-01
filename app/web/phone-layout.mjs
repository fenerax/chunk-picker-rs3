export const PHONE_QUERY = '(max-width:720px), (max-width:980px) and (max-height:500px) and (pointer:coarse)';
export const PHONE_TAB_KEY = 'picker.phone-tab';
const tabs = ['map', 'tasks', 'more'];

// Every visible banner takes space above the workspace, including updates.
export function observeScreenBars(document, Observer = globalThis.ResizeObserver) {
  const bars = [document.querySelector('.topbar'), ...['guest-notice', 'update-banner', 'notice', 'backup-status-notice', 'sandbox-banner', 'duo-catchup', 'duo-live'].map(id => document.getElementById(id))].filter(Boolean);
  const view = document.defaultView;
  let pending = false;
  const revealFocusNow = () => {
      const active = document.activeElement, body = document.body;
      if (!document.documentElement.classList.contains('phone-layout') || !active || active === body
        || active.closest('dialog[open], #phone-tabs') || !body.contains(active)) return;
      const box = active.getBoundingClientRect(), port = body.getBoundingClientRect();
      const top = port.top + body.clientTop, bottom = top + body.clientHeight;
      // A status/banner can grow after native focus scrolling has finished.
      // Reveal the whole target on focus or layout changes, never on a user's
      // ordinary scroll, and leave top-layer dialogs to their own scrollport.
      if (box.height <= body.clientHeight && box.bottom > bottom) body.scrollTop += box.bottom - bottom;
      else if (box.top < top) body.scrollTop += box.top - top;
  };
  const revealFocus = () => {
    if (pending || !view?.requestAnimationFrame) return;
    pending = true;
    view.requestAnimationFrame(() => { pending = false; revealFocusNow(); });
  };
  document.addEventListener?.('focusin', revealFocus);
  const observer = new Observer(() => {
    document.documentElement.style.setProperty('--topbar-height', `${bars.reduce((height, bar) => height + bar.getBoundingClientRect().height, 0)}px`);
    // ResizeObserver runs after layout. Correct a displaced focus target in
    // this delivery, before paint, rather than leaving it clipped for a frame.
    if (view) revealFocusNow();
  });
  for (const bar of bars) observer.observe(bar);
  if (document.body) observer.observe(document.body);
  return observer;
}

// Move the actual panels and tools, so their listeners and future menu entries
// keep one owner. Their original positions are restored above the breakpoint.
export function createPhoneLayout({ root, tabBar, buttons, panels, tools, moreTools, moreMap, recent, summary, leadingTool, promotedTools = [], phoneLabels = [], media, storage, onChange = () => {} }) {
  let chosen = 'map', mounted = false;
  try { const saved = storage?.getItem(PHONE_TAB_KEY); if (tabs.includes(saved)) chosen = saved; } catch {}
  const moves = [[tools, moreTools], [recent, moreMap], [summary, moreMap]].map(([node, host]) => ({ node, host, parent: node.parentNode, next: node.nextSibling }));
  const promoted = promotedTools.filter(item => item?.node?.parentNode).map(({ node, before }) => ({ node, before, parent: node.parentNode, next: node.nextSibling }));
  const labels = phoneLabels.filter(item => item?.node);
  const panelSemantics = Object.fromEntries(tabs.map(tab => [tab, {
    role: panels[tab].getAttribute('role'), labelledby: panels[tab].getAttribute('aria-labelledby'),
  }]));

  function render() {
    const phone = media.matches;
    root.classList.toggle('phone-layout', phone);
    root.dataset.phoneTab = chosen;
    tabBar.hidden = !phone;
    for (const tab of tabs) {
      panels[tab].hidden = phone ? tab !== chosen : tab === 'more';
      for (const [name, value] of [['role', phone ? 'tabpanel' : panelSemantics[tab].role], ['aria-labelledby', phone ? buttons[tab].id : panelSemantics[tab].labelledby]]) {
        if (value == null) panels[tab].removeAttribute(name); else panels[tab].setAttribute(name, value);
      }
      buttons[tab].setAttribute('aria-selected', String(tab === chosen));
      buttons[tab].tabIndex = tab === chosen ? 0 : -1;
    }
    onChange(chosen, phone);
  }

  function select(tab, { persist = true, focus = false } = {}) {
    if (!tabs.includes(tab)) return false;
    chosen = tab;
    if (persist) { try { storage?.setItem(PHONE_TAB_KEY, tab); } catch {} }
    render();
    if (focus && media.matches) buttons[tab].focus();
    return true;
  }

  function adapt() {
    for (const { node, host, parent, next } of moves) {
      if (media.matches) host.append(node);
      else parent.insertBefore(node, next);
    }
    if (media.matches) {
      for (const { node, before } of promoted) tools.insertBefore(node, before?.parentNode === tools ? before : null);
    } else {
      for (const { node, parent, next } of [...promoted].reverse()) parent.insertBefore(node, next?.parentNode === parent ? next : null);
    }
    for (const { node, phone, desktop, datasetHost, datasetKey } of labels) {
      node.textContent = media.matches ? phone : desktop;
      if (datasetHost?.dataset && datasetKey) {
        if (media.matches) datasetHost.dataset[datasetKey] = phone;
        else delete datasetHost.dataset[datasetKey];
      }
    }
    // Keep visual, keyboard and reading order together when Account leads More.
    if (leadingTool) tools.insertBefore(leadingTool, media.matches ? tools.children[0] : null);
    // A menu anchored in the previous layout should not linger after a resize.
    for (const menu of tools.querySelectorAll('details')) menu.open = false;
    render();
  }

  function mount() {
    if (mounted) return;
    mounted = true;
    for (const tab of tabs) {
      buttons[tab].addEventListener('click', () => select(tab));
      buttons[tab].addEventListener('keydown', event => {
        const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
        const next = event.key === 'Home' ? 'map' : event.key === 'End' ? 'more' : offset ? tabs[(tabs.indexOf(tab) + offset + tabs.length) % tabs.length] : null;
        if (next) { event.preventDefault(); select(next, { focus: true }); }
      });
    }
    media.addEventListener('change', adapt);
    adapt();
  }
  return { mount, select, get tab() { return chosen; }, get isPhone() { return media.matches; } };
}
