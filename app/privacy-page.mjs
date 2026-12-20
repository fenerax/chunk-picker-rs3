// The data notice shown before sign-in. Every statement here describes code or
// documentation in this repository; deployment facts (contact, status page,
// data location, backup retention) come only from operator configuration.
import { USAGE_RETENTION_DAYS } from './storage/usage.mjs';

const MAX_TEXT = 200, MAX_URL = 300, DAY_MS = 86400000;
const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

function text(name, value, max = MAX_TEXT) {
  if (value === undefined || value === null || value === '') return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (trimmed.length > max || /[<>\u0000-\u001f\u007f-\u009f]/.test(trimmed)) throw new TypeError(`${name} must be plain text of at most ${max} characters, without markup.`);
  return trimmed;
}
function webAddress(value) {
  if (!value || value.length > MAX_URL || /\s/.test(value)) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
}

/**
 * Validated operator settings for the notice. Throws at startup on markup,
 * overlong values or a status address that is not a plain http(s) URL.
 */
export function siteNoticeSettings({ operatorContact, statusUrl, dataLocation, backupRetentionMs } = {}) {
  const contact = text('RS3_OPERATOR_CONTACT', operatorContact);
  const status = text('RS3_STATUS_URL', statusUrl, MAX_URL);
  if (status && !webAddress(status)) throw new TypeError(`RS3_STATUS_URL must be an http or https address of at most ${MAX_URL} characters.`);
  if (backupRetentionMs !== undefined && (!Number.isSafeInteger(backupRetentionMs) || backupRetentionMs <= 0)) throw new TypeError('Backup retention must be a positive finite number of milliseconds.');
  return Object.freeze({
    contact, contactUrl: contact ? webAddress(contact) : null, statusUrl: status ? webAddress(status) : null,
    dataLocation: text('RS3_DATA_LOCATION', dataLocation),
    backupRetentionDays: backupRetentionMs === undefined ? null : Math.max(1, Math.round(backupRetentionMs / DAY_MS)),
  });
}

const link = (href, label) => `<a href="${escape(href)}" rel="noopener noreferrer">${escape(label)}</a>`;
function contactHTML(notice) {
  if (!notice?.contact) return 'Contact the person who invited you.';
  return `Contact the site operator: ${notice.contactUrl ? link(notice.contactUrl, notice.contact) : escape(notice.contact)}`;
}

/** One line for the sign-in, beta and invitation pages. */
export function siteNoticeFooter(notice) {
  const parts = ['<a href="/privacy">What this site stores</a>', contactHTML(notice)];
  if (notice?.statusUrl) parts.push(link(notice.statusUrl, 'Service status'));
  return `<p class="signin-help signin-notice">${parts.join(' · ')}</p>`;
}

export function renderPrivacyPage(notice) {
  const retention = notice?.backupRetentionDays
    ? `Backup copies are kept for about ${notice.backupRetentionDays} day${notice.backupRetentionDays === 1 ? '' : 's'}, then expire.`
    : 'Backup copies are kept for a period the site operator sets.';
  const location = notice?.dataLocation
    ? `Where the server and its backups are kept: ${escape(notice.dataLocation)}`
    : 'Ask the site operator where the server and its backups are kept.';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <meta name="referrer" content="no-referrer">
  <title>What this site stores · Chunk Picker RS3</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="stylesheet" href="/auth/signin.css">
</head>
<body class="signin-page">
  <main class="signin-content privacy-content" aria-labelledby="privacy-title">
    <p class="signin-brand">Chunk Picker <span>RS3</span></p>
    <h1 id="privacy-title">What this site stores</h1>
    <p>This is a test version of the picker. This page lists what it keeps about you, who can see it and how to remove it.</p>
    <h2>When you sign in</h2>
    <ul>
      <li>The name of the sign-in service you used (Discord or Google) and the account number that service gives the site. The site does not ask for your email address, display name or profile picture, and does not store them.</li>
      <li>A login with a random ID and the time it was created.</li>
      <li>A sign-in cookie. The server keeps only a scrambled copy (a hash) of it and its expiry date. A sign-in lasts up to 30 days.</li>
    </ul>
    <h2>While you play</h2>
    <ul>
      <li>The RuneScape names you type when you add a character.</li>
      <li>Your maps: unlocked chunks, tasks, notes, settings and History (the list of changes and who made them).</li>
      <li>Usage counts: how many times a day each window or control was used, counted per person and as phone or desktop. Nothing you type is included. Counting is on by default. Switch it off in Settings under “Count which windows I use”. The same switch controls timings of selected actions, which are stored without your name.</li>
      <li>Feedback you send, with your login. Unless you untick the box, it also includes what you were looking at: the open chunk, tab, player and screen size. The site operator may copy a report into a public issue on the project’s GitHub page. Before that, the site asks them to remove player names, identities and save details.</li>
      <li>If you create a game plugin key, the plugin sends your position in the game, skills, quests, equipment, bank and coins. Your position is kept in memory for ten minutes and never saved. Other reports can tick tasks or update your map, and those changes appear in History. The site stores only a hash of the key.</li>
    </ul>
    <h2>Who can see it</h2>
    <ul>
      <li>Players in your group see the group’s maps, tasks, notes, History and character names.</li>
      <li>The site operator runs the server and can read what it stores. Only the site operator sees usage counts and feedback; group owners do not.</li>
      <li>The site uses no analytics or advertising services.</li>
    </ul>
    <h2>How long and where</h2>
    <ul>
      <li>Your maps stay until you delete them.</li>
      <li>Usage counts are kept for ${USAGE_RETENTION_DAYS} days. Action timings are kept as hourly totals for 7 days.</li>
      <li>The newest 2,000 feedback reports are kept.</li>
      <li>${retention}</li>
      <li>${location}</li>
    </ul>
    <h2>Deleting your data</h2>
    <ul>
      <li>On the Your characters page, open “Delete login”. This deletes your login, linked sign-ins, sessions, plugin keys and characters. You can also delete group maps where you are the last player.</li>
      <li>Group maps that other players keep using stay, and their History still names your character. Past maps and backup copies are not erased at once; they expire later.</li>
      <li>Feedback you sent and usage counts in a remaining group are not removed by “Delete login”. Ask the site operator to remove them.</li>
    </ul>
    <h2>Beta rules</h2>
    <ul>
      <li>This is a test. Maps may be reset or lost, and features may change or stop working.</li>
      <li>The site is provided as is, without any warranty.</li>
    </ul>
    <h2>Contact</h2>
    <p>${contactHTML(notice)}</p>
    ${notice?.statusUrl ? `<p>${link(notice.statusUrl, 'Service status')}</p>` : ''}
    <p><a href="/">Back to the picker</a></p>
  </main>
</body>
</html>`;
}

/** Serves /privacy for any visitor, signed in or not. */
export function handlePrivacyRoute(request, response, route, notice) {
  if (route !== '/privacy' || !['GET', 'HEAD'].includes(request.method)) return false;
  const body = renderPrivacyPage(notice);
  // Static markup only: no scripts, forms, frames or third-party requests.
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });
  response.end(request.method === 'HEAD' ? undefined : body);
  return true;
}
