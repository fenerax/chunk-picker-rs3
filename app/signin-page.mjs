import { siteNoticeFooter } from './privacy-page.mjs';

const providerNames = { discord: 'Discord', google: 'Google' };
const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

// A server-rendered form in the picker's established warm charcoal and gold palette.
// Provider destinations are fixed locally; no provider scripts, images or fonts load here.
export function renderSignInPage({ providers = [], heading = 'Sign in', message, continueInvite = false, claim = false, help = true, home = false, linkAccount = false, returnTo, guestModeEnabled = false, betaBootstrap = false, signedIn = false, notice } = {}) {
  const available = [...new Set(providers.map(provider => typeof provider === 'string' ? provider : provider?.id ?? provider?.provider))].filter(provider => Object.hasOwn(providerNames, provider));
  const query = !linkAccount && returnTo && returnTo !== '/' ? `?${new URLSearchParams({ returnTo })}` : '';
  const links = available.map(provider => `<a class="signin-provider" href="${escape(`/auth/${linkAccount ? 'link/' : ''}${provider}${query}`)}">Sign in with ${providerNames[provider]}</a>`).join('\n');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <meta name="referrer" content="no-referrer">
  <title>${escape(heading)} · Chunk Picker RS3</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="stylesheet" href="/auth/signin.css">
  ${betaBootstrap ? '<script type="module" src="/auth/beta.mjs"></script>' : ''}
</head>
<body class="signin-page">
  <main class="signin-content" aria-labelledby="signin-title">
    <p class="signin-brand">Chunk Picker <span>RS3</span></p>
    <h1 id="signin-title">${escape(heading)}</h1>
    ${message ? `<p class="signin-message" role="status">${escape(message)}</p>` : ''}
    ${betaBootstrap ? '<noscript>Enable JavaScript to open your beta invitation.</noscript>' : ''}
    ${betaBootstrap ? `<div id="beta-recovery" class="signin-providers" hidden>${signedIn ? '<a class="signin-provider" href="/">Open your map</a>' : '<a class="signin-provider" href="/auth/signin">Sign in to an existing account</a>'}</div>` : ''}
    ${home ? '<a class="signin-provider" href="/">Open your picker</a>' : ''}${links ? `<div class="signin-providers" aria-label="Sign-in providers">${links}</div>` : ''}
    ${claim ? '<form class="signin-claim" method="post" action="/auth/claim"><button type="submit">Use this invitation with this account</button></form>' : ''}
    ${continueInvite ? '<form class="signin-invite" method="post" action="/auth/invite"><button type="submit">Continue with invite link</button></form>' : ''}
    ${guestModeEnabled && heading === 'Sign in' && !linkAccount ? '<p><a class="signin-provider" href="/guest/">Try without signing in</a></p><p class="signin-help">Guest progress stays only in this browser. Download a save to keep a copy.</p>' : ''}
    ${help && !links && !claim && !continueInvite ? '<p class="signin-help">No sign-in providers are available. Contact the picker administrator for access.</p>' : ''}
    <p class="signin-help">Use the invitation shared with you to access this picker.</p>
    ${siteNoticeFooter(notice)}
  </main>
</body>
</html>`;
}
