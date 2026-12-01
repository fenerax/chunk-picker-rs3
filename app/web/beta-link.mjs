// Fragments never reach the HTTP request or Referer. Remove it before any
// asynchronous work, then use the same bounded preauth continuation as invites.
const DEFAULT_HEADING = 'Welcome to the beta';
const ERROR_HEADING = 'Beta link unavailable';
const UNAVAILABLE_MESSAGE = 'This beta link is unavailable. Ask the person who invited you for a new link.';

export function initBetaLink({
  location = globalThis.location,
  history = globalThis.history,
  document = globalThis.document,
  window = globalThis.window,
  fetch = globalThis.fetch,
} = {}) {
  const message = document.querySelector?.('.signin-message') ?? null;
  const heading = document.getElementById?.('signin-title') ?? document.querySelector?.('h1') ?? null;
  const recovery = document.getElementById?.('beta-recovery') ?? null;
  let activeRun = 0;

  async function validateCurrentHash() {
    const run = ++activeRun;
    const secret = location.hash.slice(1);
    history.replaceState(null, '', location.pathname);
    if (heading) heading.textContent = DEFAULT_HEADING;
    if ('title' in document) document.title = `${DEFAULT_HEADING} · Chunk Picker RS3`;
    if (message) message.textContent = 'Checking your invitation…';
    if (recovery) recovery.hidden = true;
    try {
      if (!/^bet_[A-Za-z0-9_-]{43}$/.test(secret)) throw new Error(UNAVAILABLE_MESSAGE);
      const result = await fetch('/auth/beta', {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret }),
      });
      const body = await result.json().catch(() => ({}));
      if (run !== activeRun) return;
      if (!result.ok) throw new Error(body.message || UNAVAILABLE_MESSAGE);
      location.replace('/auth/beta/signin');
    } catch (error) {
      if (run !== activeRun) return;
      if (heading) heading.textContent = ERROR_HEADING;
      if ('title' in document) document.title = `${ERROR_HEADING} · Chunk Picker RS3`;
      if (message) message.textContent = error?.message || UNAVAILABLE_MESSAGE;
      if (recovery) recovery.hidden = false;
    }
  }

  const onHashChange = () => {
    if (!location.hash) return;
    void validateCurrentHash();
  };
  window?.addEventListener?.('hashchange', onHashChange);
  const initial = validateCurrentHash();
  return { initial, validateCurrentHash, dispose: () => window?.removeEventListener?.('hashchange', onHashChange) };
}

if (globalThis.document?.querySelector?.('.signin-message')) {
  initBetaLink();
}
