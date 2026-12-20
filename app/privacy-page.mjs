// The data notice shown before sign-in. Every statement here describes code or
// documentation in this repository; deployment facts (contact, status page,
// data location, backup retention) come only from operator configuration.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { USAGE_RETENTION_DAYS } from './storage/usage.mjs';

// The page inlines the sign-in styles so it looks the same wherever it is
// served, including modes and listeners that do not serve /auth/signin.css.
const STYLES = readFileSync(new URL('./web/signin.css', import.meta.url), 'utf8');
const STYLE_HASH = createHash('sha256').update(STYLES).digest('base64');

const MAX_TEXT = 200, MAX_URL = 300, DAY_MS = 86400000;
const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

function text(name, value, max = MAX_TEXT) {
  if (value === undefined || value === null || value === '') return null;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(String(value))) throw new TypeError(`${name} must be plain text of at most ${max} characters, without markup.`);
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (trimmed.length > max || /[<>]/.test(trimmed)) throw new TypeError(`${name} must be plain text of at most ${max} characters, without markup.`);
  return trimmed;
}
function webAddress(value) {
  if (!value || value.length > MAX_URL || /\s/.test(value)) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
}

// Any address inside the text, in any spelling the URL parser accepts, must not carry
// sign-in details: the page is public.
function hasCredentials(value) {
  if (/:\/\/[^\s/?#]*@/.test(value)) return true;
  for (const token of value.split(/\s+/)) {
    for (const match of token.matchAll(/[a-z][a-z0-9+.-]*:/gi)) {
      try { const url = new URL(token.slice(match.index)); if (url.username || url.password) return true; } catch {}
    }
  }
  return false;
}

/**
 * Validated operator settings for the notice. Throws at startup on markup,
 * overlong values or a status address that is not a plain http(s) URL.
 */
export function siteNoticeSettings({ operatorContact, statusUrl, dataLocation, backupRetentionMs } = {}) {
  const contact = text('RS3_OPERATOR_CONTACT', operatorContact);
  // A single word that starts with a scheme is an address, never plain text, so
  // credentials or other schemes cannot reach the page as readable text.
  if (contact && ((/^[a-z][a-z0-9+.-]*:\S*$/i.test(contact) && !webAddress(contact)) || hasCredentials(contact))) throw new TypeError(`RS3_OPERATOR_CONTACT must be plain text, or an http or https address without sign-in details of at most ${MAX_URL} characters.`);
  const status = text('RS3_STATUS_URL', statusUrl, MAX_URL);
  if (status && !webAddress(status)) throw new TypeError(`RS3_STATUS_URL must be an http or https address of at most ${MAX_URL} characters.`);
  const location = text('RS3_DATA_LOCATION', dataLocation);
  if (location && hasCredentials(location)) throw new TypeError('RS3_DATA_LOCATION must not contain an address with sign-in details.');
  if (backupRetentionMs !== undefined && (!Number.isSafeInteger(backupRetentionMs) || backupRetentionMs <= 0)) throw new TypeError('Backup retention must be a positive finite number of milliseconds.');
  return Object.freeze({
    contact, contactUrl: contact ? webAddress(contact) : null, statusUrl: status ? webAddress(status) : null,
    dataLocation: location,
    backupRetention: backupRetentionMs === undefined ? null : retentionText(backupRetentionMs),
  });
}

// New tab: following a link must not interrupt a sign-in or beta-link exchange.
function retentionText(ms) {
  const [unit, size] = ms >= DAY_MS ? ['day', DAY_MS] : ms >= 3600000 ? ['hour', 3600000] : ms >= 60000 ? ['minute', 60000] : ms >= 1000 ? ['second', 1000] : ['millisecond', 1];
  const count = Math.max(1, Math.round(ms / size));
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

const link = (href, label) => `<a href="${escape(href)}" target="_blank" rel="noopener noreferrer">${escape(label)}</a>`;
const GENERIC_CONTACT = 'Contact the person who invited you or who runs this site.';
function contactHTML(notice) {
  if (!notice?.contact) return GENERIC_CONTACT;
  return `Contact the site operator: ${notice.contactUrl ? link(notice.contactUrl, notice.contact) : escape(notice.contact)}`;
}

/** One line for the sign-in, beta and invitation pages. */
export function siteNoticeFooter(notice) {
  const parts = [link('/privacy', 'What this site stores'), contactHTML(notice)];
  if (notice?.statusUrl) parts.push(link(notice.statusUrl, 'Service status'));
  return `<p class="signin-help signin-notice">${parts.join(' · ')}</p>`;
}

export function renderPrivacyPage(notice) {
  const retention = notice?.backupRetention
    ? `The site operator’s stated policy is to keep backup copies for about ${escape(notice.backupRetention)}.`
    : 'The site operator decides how long backup copies are kept; this site has not stated a period.';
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
  <style>${STYLES}</style>
</head>
<body class="signin-page">
  <main class="signin-content privacy-content" aria-labelledby="privacy-title">
    <p class="signin-brand">Chunk Picker <span>RS3</span></p>
    <h1 id="privacy-title">What this site stores</h1>
    <p>This page lists what the picker keeps about you, who can see it and how to remove it.</p>
    <h2>When you sign in</h2>
    <ul>
      <li>The name of the sign-in service you used (Discord or Google) and the ID that service gives your account. The site keeps no other profile details from that service, such as your email address, display name or profile picture.</li>
      <li>A login with a random ID and the time it was created.</li>
      <li>A sign-in cookie. The server keeps only a scrambled copy (a hash) of it, its expiry date and what it opens: your login, sign-in service, group or link. A sign-in lasts up to 30 days.</li>
    </ul>
    <h2>While you play</h2>
    <ul>
      <li>The RuneScape names you type when you add a character.</li>
      <li>Your maps: unlocked chunks, tasks, notes, settings and History (the list of changes and who made them).</li>
      <li>Usage counts: how many times a day the picker’s tracked windows and controls were used, counted per player and as phone or desktop. People on view-only or unlinked links can share one count. Nothing you type is included. Counting is on by default. Switch it off in Settings under “Count which windows I use”. The same switch stops your browser sending timings of the windows and controls you use, which are stored without your name. Server timings and loading-speed samples that help fix slow pages are kept without that switch.</li>
      <li>Feedback you send, with the login, link or player it came from. Unless you untick the box, it also includes what you were looking at: the open chunk, tab, player and screen size, and the task if you report one from a task. The site operator may copy a report into a public issue on the project’s GitHub page. Before that, the site asks them to remove player names, identities and save details.</li>
      <li>If you create a game plugin key, the plugin sends your position in the game, skills, quests, equipment, bank and coins. Your position counts as current for ten minutes. It is held only in the server’s memory and never written to disk. Other reports can tick tasks or update your map, and those changes appear in History. The site stores only a hash of the key.</li>
    </ul>
    <h2>Who can see it</h2>
    <ul>
      <li>Players in your group see the group’s maps, tasks, notes, History and character names. So does anyone holding a view-only link to the group.</li>
      <li>While a player has plugin testing mode on, anyone who can open the group’s map, including view-only links, can see that player’s recent position in the game.</li>
      <li>The site operator runs the server and can read what it stores. Only site administrators see usage counts and all feedback; group owners do not. Under “Your feedback” you see reports sent from your login, or from the link or player you used, so people who share a player link see each other’s reports there.</li>
      <li>The picker’s code includes no analytics or advertising services.</li>
    </ul>
    <h2>How long and where</h2>
    <ul>
      <li>Your maps stay until you delete them.</li>
      <li>Usage counts cover the last ${USAGE_RETENTION_DAYS} days; older days are removed the next time the server reads or writes them. Timings are reported as hourly totals for the last 7 days; older totals are removed from the server’s timing file when it next saves new timings.</li>
      <li>The newest 2,000 feedback reports are kept.</li>
      <li>${retention}</li>
      <li>${location}</li>
    </ul>
    <h2>Deleting your data</h2>
    <ul>
      <li>If this site has a Your characters page, open “Delete login” there. After you confirm the list, it deletes your login, linked sign-ins, sessions, plugin keys and characters. Groups you own may need to be handed over or deleted as part of that; the page shows what applies. If you do not see “Delete login”, ask the site operator.</li>
      <li>Group maps that other players keep using stay, and their History still names your character. Past maps are kept until the site operator removes them. Backup copies follow the operator’s backup policy.</li>
      <li>Feedback you sent and usage counts in a remaining group are not removed by “Delete login”. Ask the site operator to remove them.</li>
    </ul>
    <h2>Beta rules</h2>
    <ul>
      <li>During the beta, maps may be reset or lost, and features may change or stop working.</li>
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
export function handlePrivacyRoute(request, response, route, notice, { secure = false } = {}) {
  if (route !== '/privacy' || !['GET', 'HEAD'].includes(request.method)) return false;
  const body = renderPrivacyPage(notice);
  // Static markup only: no scripts, forms, frames or third-party requests.
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    ...(secure ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
    'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` });
  response.end(request.method === 'HEAD' ? undefined : body);
  return true;
}
