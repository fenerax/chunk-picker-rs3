import { PLAY_V2_VIEW, hydratePlayV2, indexTaskCatalogue } from '../play-v2-hydrate.mjs';

const PLAY_V1_VIEW = 'play-v1';
const TASKS_ROUTE = /^\/api\/tasks(?:\?|$)/;

/**
 * Browser side of the compact play-v2 task protocol.
 *
 * The static task catalogue loads once, in the background, for the document's
 * dataset digest; the browser's HTTP cache revalidates it with its ETag. Until
 * it is ready, and whenever it is disabled, a reply fails to hydrate or carries
 * another catalogue digest, every task read stays on (or returns to) play-v1.
 */
export function createTaskCatalogue({ read, digest, assetPrefix = () => '', enabled = () => true, now = () => Date.now() }) {
  let index, loading, failed = false, retryAt = 0;

  const ready = () => !!index && !failed && enabled();

  /** Start the one background catalogue read. Never rejects. */
  function load() {
    if (index || loading || failed || !enabled() || now() < retryAt) return loading ?? Promise.resolve(index);
    const datasetDigest = digest();
    if (typeof datasetDigest !== 'string' || !datasetDigest) return Promise.resolve(undefined);
    loading = (async () => {
      try {
        const pinned = globalThis.document?.querySelector?.('meta[name="rs3-task-catalogue"]')?.getAttribute?.('content') || '';
        const url = `/api/task-catalogue?digest=${encodeURIComponent(datasetDigest)}${/^[a-f0-9]{64}$/.test(pinned) ? `&catalogue=${pinned}` : ''}`;
        const { response, value } = await read(url);
        // 503: no task worker has published it yet. A later paint asks again.
        if (response.status === 503) { retryAt = now() + 30_000; return undefined; }
        if (!response.ok) { failed = true; return undefined; }
        const indexed = indexTaskCatalogue(value);
        if (indexed.datasetDigest !== datasetDigest || digest() !== datasetDigest) { failed = true; return undefined; }
        index = indexed;
        return index;
      } catch {
        // A missing route (guest transport, older server) or bad catalogue keeps play-v1.
        failed = true; return undefined;
      } finally { loading = undefined; }
    })();
    return loading;
  }

  /** The play view to ask for now. */
  const view = () => ready() ? PLAY_V2_VIEW : PLAY_V1_VIEW;
  /** The loaded catalogue's digest, sent with every compact opt-in so the
   * server answers play-v1 instead of a list this catalogue cannot hydrate. */
  const catalogueDigest = () => ready() ? index.catalogueDigest : undefined;

  /** A play-v2 path for a play-v1 GET /api/tasks path, or undefined to keep it. */
  function requestPath(path, options) {
    if (!ready() || typeof path !== 'string' || !TASKS_ROUTE.test(path) || (options?.method && options.method.toUpperCase() !== 'GET')) return undefined;
    const [route, query = ''] = path.split('?');
    const params = new URLSearchParams(query);
    if (params.get('view') !== PLAY_V1_VIEW) return undefined;
    params.set('view', PLAY_V2_VIEW);
    params.set('catalogue', index.catalogueDigest);
    return `${route}?${params}`;
  }

  /** Hydrate a play-v2 value into its exact play-v1 value; anything else is returned unchanged. Throws when it cannot. */
  function hydrate(value) {
    if (!value || typeof value !== 'object' || value.format !== PLAY_V2_VIEW) return value;
    if (!index || value.catalogueDigest !== index.catalogueDigest) throw Object.assign(new TypeError('play-v2: the task catalogue is not loaded'), { code: 'PLAY_V2_CATALOGUE_MISMATCH' });
    return hydratePlayV2(value, index);
  }

  /** Stop asking for play-v2 after a reply could not be hydrated. */
  function reject() { failed = true; }

  return { load, view, catalogueDigest, ready, requestPath, hydrate, reject, get index() { return index; } };
}

/**
 * Wrap a request reader so play-v1 GET /api/tasks reads travel as play-v2 when
 * the catalogue is ready. Hydration failure re-reads the original play-v1 path.
 */
export function playV2RequestReader(readRequest, catalogue) {
  return async (path, options, readOptions) => {
    const compactPath = catalogue()?.requestPath(path, options);
    if (!compactPath) return readRequest(path, options, readOptions);
    // A caller-supplied reader parses a different body shape; leave it on play-v1.
    if (readOptions?.readJSON) return readRequest(path, options, readOptions);
    const result = await readRequest(compactPath, options, readOptions);
    if (!result.response.ok || result.value?.format !== PLAY_V2_VIEW) return result;
    try { return { response: result.response, value: catalogue().hydrate(result.value) }; }
    catch {
      catalogue().reject();
      if (options?.signal?.aborted) throw Object.assign(new Error('Request abandoned.'), { name: 'AbortError' });
      return readRequest(path, options, readOptions);
    }
  };
}
