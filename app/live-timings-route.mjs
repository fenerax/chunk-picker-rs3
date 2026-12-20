import { readFile } from 'node:fs/promises';
import { bodyJSON, json, httpError } from './picker-context-http.mjs';
import { checkRequestOrigin } from './security/request.mjs';
import { CLIENT_TIMING_MAX_BYTES, CLIENT_TIMING_MAX_SAMPLES } from './live-timings.mjs';
import { createUsageRateLimit } from './usage-route.mjs';
import { interactionLabels } from './web/usage-catalogue.mjs';

const assets = new Map([['/admin/live-timings', ['live-timings.html', 'text/html']], ['/admin/live-timings.mjs', ['live-timings.mjs', 'text/javascript']], ['/admin/live-timings.css', ['live-timings.css', 'text/css']]]);
export const isLiveTimingsRoute = route => assets.has(route) || ['/api/admin/live-timings', '/api/admin/cpu-profiles'].includes(route);
const clientTimingLimits = new WeakMap();
function clientTimingAdmission(timings) {
  let limit = clientTimingLimits.get(timings);
  if (!limit) { limit = createUsageRateLimit({ perIdentity: 30, global: 1200, windowMs: 60000, maxIdentities: 1000 }); clientTimingLimits.set(timings, limit); }
  return limit;
}
// interactionsAllowed: false when the login switched usage counting off; player-action
// timings from any of its tabs are then dropped, while technical timings are kept.
export async function serveClientTimings(request, response, { route, identity, security, timings, interactionsAllowed = () => true }) {
  if (route !== '/api/client-timings') return false;
  if (request.method !== 'POST') throw httpError(405, 'Method not allowed.');
  if (!identity || identity.kind === 'plugin') throw httpError(403, 'Access denied.');
  if (!timings) { await json(request, response, 200, { accepted: 0 }); return true; }
  checkRequestOrigin(request, security);
  clientTimingAdmission(timings)(identity.accountId ? `account:${identity.accountId}` : identity.inviteId ? `invite:${identity.inviteId}` : identity.kind);
  const body = await bodyJSON(request, CLIENT_TIMING_MAX_BYTES);
  let dropped = 0;
  // An oversized batch is left whole so the usual validation still refuses it.
  if (Array.isArray(body?.samples) && body.samples.length <= CLIENT_TIMING_MAX_SAMPLES && body.samples.some(sample => Object.hasOwn(interactionLabels, sample?.action)) && !interactionsAllowed(identity)) {
    const kept = body.samples.filter(sample => !Object.hasOwn(interactionLabels, sample?.action));
    dropped = body.samples.length - kept.length; body.samples = kept;
  }
  const result = timings.recordClientBatch(body);
  if (dropped) result.dropped = dropped;
  await json(request, response, 200, result);
  return true;
}
export async function serveLiveTimings(request, response, { route, identity, security, timings, profiles }) {
  if (!isLiveTimingsRoute(route)) return false;
  if (!identity?.admin || identity.readOnly || (security.publicRequest && !identity.publicAdmin) || identity.kind === 'plugin') throw httpError(403, 'Administrator access requires a private connection.');
  if (!timings || !profiles) throw httpError(503, 'Live timings unavailable.');
  if (['GET', 'HEAD'].includes(request.method)) {
    if (assets.has(route)) {
      const [file, type] = assets.get(route), bytes = await readFile(new URL(`./web/${file}`, import.meta.url));
      response.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Content-Length': bytes.length });
      response.end(request.method === 'HEAD' ? undefined : bytes);
    } else if (route === '/api/admin/live-timings') await json(request, response, 200, { ...timings.summary(), profile: profiles.status(), profiles: await profiles.list() });
    else {
      const name = new URL(request.url, 'http://localhost').searchParams.get('name') ?? '';
      const bytes = await profiles.download(name);
      response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="${name}"`, 'Content-Length': bytes.length });
      response.end(request.method === 'HEAD' ? undefined : bytes);
    }
    return true;
  }
  if (request.method !== 'POST' || route !== '/api/admin/cpu-profiles') throw httpError(405, 'Method not allowed.');
  checkRequestOrigin(request, security);
  const body = await bodyJSON(request, 1024);
  if (body.action === 'stop') await profiles.stop();
  else if (body.action === 'start') await profiles.start(body.seconds ?? 180);
  else throw httpError(400, 'Choose start or stop.');
  await json(request, response, 200, profiles.status()); return true;
}
