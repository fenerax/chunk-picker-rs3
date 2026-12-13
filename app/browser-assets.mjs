import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { preparationSourceDigest } from './preparation-key.mjs';
import { rewriteHtmlStylesheets } from './stylesheet-bundle.mjs';

const STATIC_IMPORT_RE = /(?:^|[;\n])\s*(?:import|export)\s+(?:[\s\S]*?\bfrom\s+)?["'](\.[^"']+\.mjs)["']/g;
const MODULE_IMPORT_RE = /((?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)["'])(\.[^"']+)(["'])/g;
const CSS_URL_RE = /url\((['"]?)\/(?!\/|v\/|guest\/|assets\/)/g;

export function resolveStaticModuleFile(root, webRoot, route) {
  if (route.startsWith('/core/')) return path.join(root, 'app', 'core', route.slice('/core/'.length));
  if (route.startsWith('/data/')) return path.join(root, 'app', 'data', route.slice('/data/'.length));
  if (route.startsWith('/tasks/')) return path.join(root, 'app', 'tasks', route.slice('/tasks/'.length));
  if (route.startsWith('/training/')) return path.join(root, 'app', 'training', route.slice('/training/'.length));
  const inWeb = path.join(webRoot, route.slice(1));
  try { if (statSync(inWeb).isFile()) return inWeb; } catch {}
  const inApp = path.join(root, 'app', route.slice(1));
  try { if (statSync(inApp).isFile()) return inApp; } catch {}
  return null;
}

function collectStaticPreloads(root, webRoot, entryRoute = '/main.mjs') {
  const seen = new Set();
  const queue = [entryRoute];
  const order = [];
  while (queue.length && seen.size < 400) {
    const route = queue.shift();
    if (seen.has(route)) continue;
    seen.add(route);
    const file = resolveStaticModuleFile(root, webRoot, route);
    if (!file) continue;
    if (route !== entryRoute) order.push(route);
    let source;
    try { source = readFileSync(file, 'utf8'); } catch { continue; }
    for (const match of source.matchAll(STATIC_IMPORT_RE)) {
      const target = new URL(match[1], `http://localhost${route}`).pathname;
      if (!seen.has(target)) queue.push(target);
    }
  }
  return order;
}

const manifestCache = new Map();
export function computeBrowserAssetManifest({ root, webRoot, datasetDigest = '', extraSeed = '' }) {
  const cacheKey = `${root}\0${webRoot}\0${datasetDigest}\0${extraSeed}`;
  const cached = manifestCache.get(cacheKey);
  if (cached) return cached;
  const hash = createHash('sha256');
  hash.update('browser-assets-v1\0');
  hash.update(String(datasetDigest));
  hash.update('\0');
  hash.update(preparationSourceDigest());
  hash.update('\0');
  hash.update(String(extraSeed));
  hash.update('\0');
  const visit = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && /\.(?:css|html|svg)$/.test(entry.name)) {
        hash.update(path.relative(webRoot, full).replace(/\\/g, '/')).update('\0').update(readFileSync(full));
      }
    }
  };
  visit(webRoot);
  const version = hash.digest('hex').slice(0, 16);
  const prefix = `/v/${version}`;
  const preloads = Object.freeze(collectStaticPreloads(root, webRoot, '/main.mjs').map(route => `${prefix}${route}`));
  const manifest = Object.freeze({ version, prefix, preloads });
  manifestCache.set(cacheKey, manifest);
  return manifest;
}

export function rewriteVersionedModule(source, innerRoute, prefix) {
  return source.replace(
    MODULE_IMPORT_RE,
    (_, before, specifier, after) => `${before}${prefix}${new URL(specifier, `http://localhost${innerRoute}`).pathname}${after}`,
  );
}

export function rewriteVersionedCss(css, prefix) {
  return css.replace(CSS_URL_RE, `url($1${prefix}/`);
}

export function rewriteVersionedHtml(html, { prefix, preloads = [], runtimeScope = '', taskCatalogueDigest = '', bundledEntry = true }) {
  let out = rewriteHtmlStylesheets(html, `${prefix}/app.css`);
  out = out.replace(/(<link\s+rel=["']icon["'][^>]*\bhref=["'])\/favicon\.svg(["'])/, `$1${prefix}/favicon.svg$2`);
  const metaTags = [];
  if (runtimeScope === 'legacy') metaTags.push('  <meta name="rs3-runtime-scope" content="legacy">');
  if (/^[a-f0-9]{64}$/.test(taskCatalogueDigest)) metaTags.push(`  <meta name="rs3-task-catalogue" content="${taskCatalogueDigest}">`);
  const preloadTags = bundledEntry ? [] : preloads.map(href => `  <link rel="modulepreload" href="${href}">`);
  const headExtras = [...metaTags, ...preloadTags].join('\n');
  const entryHref = `${prefix}/${bundledEntry ? 'app.mjs' : 'main.mjs'}`;
  const replacement = `${headExtras ? `${headExtras}\n  ` : ''}<script type="module" src="${entryHref}"></script>`;
  out = out.replace(/<script\s+type=["']module["']\s+src=["']\/main\.mjs["']><\/script>/, replacement);
  return out;
}
