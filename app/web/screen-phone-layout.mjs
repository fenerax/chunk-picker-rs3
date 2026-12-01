import { createPhoneLayout, PHONE_QUERY } from './phone-layout.mjs';

export function createScreenPhoneLayout(c) {
  if (!globalThis.matchMedia) return;
  const root = document.documentElement;
  c.defaultMapHint = (phone = c.phoneLayout?.isPhone) => c.sandbox?.active
    ? (phone ? 'Sandbox: tap chunks to lock or unlock · Hold or use Search for details' : 'Sandbox: click chunks to lock or unlock · Right-click or Search for details')
    : (phone ? 'Drag to pan · Pinch to zoom · Tap for chunk info · Hold for chunk menu' : 'Drag to pan · Scroll to zoom · Click for chunk info');
  c.phoneLayout = createPhoneLayout({
    root, media: matchMedia(PHONE_QUERY), storage: (() => { try { return localStorage; } catch { return null; } })(),
    tabBar: c.$('phone-tabs'), buttons: { map: c.$('phone-tab-map'), tasks: c.$('phone-tab-tasks'), more: c.$('phone-tab-more') },
    panels: { map: c.$('map-panel'), tasks: document.querySelector('.task-sidebar'), more: c.$('phone-more') },
    tools: document.querySelector('.topbar nav'), moreTools: c.$('phone-tools'), moreMap: c.$('phone-map-summary'), leadingTool: c.$('account-tools'),
    promotedTools: ['settings-open', 'feedback-open'].map(id => ({ node: c.$(id), before: c.$('more-tools') })).filter(item => item.node),
    phoneLabels: [
      { node: c.$('more-tools')?.querySelector?.('summary'), phone: 'Map, Saves & About', desktop: 'More' },
      { node: c.$('account-tools')?.querySelector?.('.account-provider'), phone: 'Account & characters', desktop: 'Account', datasetHost: c.$('account-tools'), datasetKey: 'phoneAccountLabel' },
    ].filter(item => item.node),
    recent: c.$('recent-panel'), summary: document.querySelector('.map-summary'),
    onChange: (tab, phone) => {
      c.mapControlDiscovery?.close();
      c.closeChunkMenu(); c.stickerPicker?.close(); c.map?.cancelTouchGesture();
      const hint = c.$('map-hint');
      if (hint && !c.map?.pointerTool?.active) hint.textContent = c.defaultMapHint(phone);
    }
  });
  const showChunk = c.showChunk;
  c.showChunk = (...args) => {
    if (c.phoneLayout.isPhone) c.phoneLayout.select('map');
    return showChunk(...args);
  };
  const openDisplay = c.mapDisplay.open;
  c.panelContext.mapDisplay = c.mapDisplay.open = (...args) => {
    if (c.phoneLayout.isPhone) c.phoneLayout.select('map');
    return openDisplay(...args);
  };
  // These tools act on the map. Capture runs first so it sees a visible canvas.
  for (const id of ['map-display-open', 'screenshot-open', 'map-image-open']) c.$(id).addEventListener('click', () => {
    if (c.phoneLayout.isPhone) c.phoneLayout.select('map');
  }, true);
}
