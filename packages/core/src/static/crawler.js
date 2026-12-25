// In-process static site crawler operating directly against @cms-playground's site request dispatcher.

import { posix } from 'node:path';
import {
  SKIP_SCHEMES_RE,
  decodeHtmlEntities,
  extensionForContentType,
  hasSkippedQueryParam,
  isCssContentType,
  isHtmlContentType,
  isXmlContentType,
  normalizeRouteKey,
  normalizeUrlPathname,
  outputPathForUrlPath,
} from './rewriter.js';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 5;
const NOT_FOUND_PROBE_PATH = '/__cms-playground-404-probe__';

function getHeader(headers, name) {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === target) {
      return Array.isArray(value) ? value.join(', ') : String(value);
    }
  }
  return '';
}

function escapeHtmlAttr(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/**
 * Resolves a raw candidate URL against currentUrl and returns an internal link descriptor
 * or null if the URL is external, invalid, uses a non-HTTP scheme, or has skipped query params.
 */
function resolveInternalUrl(rawUrl, currentUrl, siteOrigin) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return null;
  }

  const decoded = decodeHtmlEntities(rawUrl).trim();
  if (!decoded || SKIP_SCHEMES_RE.test(decoded)) {
    return null;
  }

  let resolved;
  try {
    resolved = new URL(decoded, currentUrl);
  } catch {
    return null;
  }

  if (resolved.origin !== siteOrigin) {
    return null;
  }

  if (hasSkippedQueryParam(resolved.search)) {
    return null;
  }

  const normalizedPathname = normalizeUrlPathname(resolved.pathname);
  if (!normalizedPathname) {
    return null;
  }

  return {
    pathname: normalizedPathname,
    search: resolved.search || '',
    routeKey: normalizeRouteKey(normalizedPathname, resolved.search),
    requestPath: `${normalizedPathname}${resolved.search || ''}`,
  };
}

function captures(text, regex, group) {
  return Array.from(text.matchAll(regex), (match) => match[group]);
}

function stringValues(value) {
  return value && typeof value === 'object'
    ? Object.values(value).filter((entry) => typeof entry === 'string')
    : [];
}

/**
 * Lists raw URLs referenced from CSS (url(...) and @import).
 */
function cssUrls(css) {
  return [
    ...captures(css, /url\(\s*(["']?)([^)"']+)\1\s*\)/gi, 2),
    ...captures(css, /@import\s+(["'])([^"']+)\1/gi, 2),
  ];
}

/**
 * Lists raw URLs referenced from HTML (standard links, lazy attributes, SVG, OG, importmap, CSS).
 */
function htmlUrls(html) {
  // Standard + lazy-load + SVG attributes (note: <form action> is intentionally not matched).
  const urls = captures(
    html,
    /\s(?:href|src|poster|data|data-src|data-bg|data-background|xlink:href)\s*=\s*(["'])([^"']*)\1/gi,
    2
  );

  // srcset and data-srcset attributes ("img-1x.png 1x, img-2x.png 2x").
  for (const srcset of captures(html, /\s(?:srcset|data-srcset)\s*=\s*(["'])([^"']*)\1/gi, 2)) {
    urls.push(...srcset.split(',').map((candidate) => candidate.trim().split(/\s+/)[0]));
  }

  // <meta http-equiv="refresh" content="0; url=...">
  for (const content of captures(
    html,
    /<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*(["'])([^"']*)\1/gi,
    2
  )) {
    urls.push(content.match(/url\s*=\s*([^;\s]+)/i)?.[1]);
  }

  // <meta property="og:image" content="..."> and <meta name="twitter:image" content="...">
  urls.push(
    ...captures(
      html,
      /<meta\b[^>]*(?:property|name)\s*=\s*["'](?:og:image|twitter:image)["'][^>]*content\s*=\s*(["'])([^"']*)\1/gi,
      2
    )
  );

  // <script type="importmap"> JSON imports & scopes (Joomla 5/6 and modern ES modules)
  for (const json of captures(html, /<script\b[^>]*type\s*=\s*["']importmap["'][^>]*>([\s\S]*?)<\/script>/gi, 1)) {
    try {
      const { imports, scopes } = JSON.parse(json);
      urls.push(...stringValues(imports));
      if (scopes && typeof scopes === 'object') {
        urls.push(...Object.values(scopes).flatMap(stringValues));
      }
    } catch {
      // Ignore malformed importmap JSON.
    }
  }

  // Inline style="...url(...)..." and style='...url(...)...', then <style>...</style> blocks.
  for (const css of [
    ...captures(html, /\sstyle\s*=\s*"([^"]*url\([^"]*)"/gi, 1),
    ...captures(html, /\sstyle\s*=\s*'([^']*url\([^']*)'/gi, 1),
    ...captures(html, /<style\b[^>]*>([\s\S]*?)<\/style>/gi, 1),
  ]) {
    urls.push(...cssUrls(css));
  }

  return urls;
}

/**
 * Lists raw URLs referenced from XML (sitemap.xml <loc>, Atom/RSS href).
 */
function xmlUrls(xml) {
  return [
    ...captures(xml, /<loc>([^<]+)<\/loc>/gi, 1),
    ...captures(xml, /\shref\s*=\s*(["'])([^"']*)\1/gi, 2),
  ];
}

/**
 * Checks whether a normalized pathname matches any excluded prefix.
 */
function isExcludedPath(pathname, excludePrefixes = []) {
  const normalized = pathname.toLowerCase();

  for (const rawPrefix of excludePrefixes) {
    if (!rawPrefix) {
      continue;
    }
    const prefix = normalizeUrlPathname(rawPrefix)?.toLowerCase();
    if (!prefix) {
      continue;
    }
    const trimmed = prefix.length > 1 ? prefix.replace(/\/+$/, '') : prefix;
    if (normalized === trimmed || normalized.startsWith(`${trimmed}/`)) {
      return true;
    }
  }

  return false;
}

/**
 * Resolves any file-vs-directory path collisions in-place before URL rewriting and publishing.
 * Example: if both "feed" and "feed/comments" exist, relocates "feed" -> "feed/index.xml".
 */
export function resolveOutputCollisions(files, sourceToOutput) {
  const dirPrefixes = new Set();

  for (const outputPath of files.keys()) {
    let dir = posix.dirname(outputPath);
    while (dir && dir !== '.') {
      dirPrefixes.add(dir);
      dir = posix.dirname(dir);
    }
  }

  for (const outputPath of Array.from(files.keys())) {
    if (!dirPrefixes.has(outputPath)) {
      continue;
    }

    const entry = files.get(outputPath);
    const ext = extensionForContentType(entry.contentType);
    const relocated = `${outputPath}/index${ext}`;

    files.delete(outputPath);
    if (!files.has(relocated)) {
      files.set(relocated, entry);
    }

    for (const [key, mapped] of sourceToOutput.entries()) {
      if (mapped === outputPath) {
        sourceToOutput.set(key, relocated);
      }
    }
  }
}

/**
 * Crawls a booted CMS via its in-process dispatcher, returning raw files, path mappings, redirects, warnings, and errors.
 */
export async function crawlSite({
  dispatch,
  siteUrl,
  seeds = ['/'],
  optionalSeeds = ['/robots.txt', '/sitemap.xml'],
  exclude = [],
  maxPages = 500,
  probe404 = true,
  log = () => {},
}) {
  const siteOrigin = new URL(siteUrl).origin;
  const queue = [];
  const seenKeys = new Set();
  const files = new Map();
  const sourceToOutput = new Map();
  const redirects = [];
  const errors = [];
  const warnings = [];
  let pagesCount = 0;
  let maxPagesReached = false;

  const enqueue = (rawPath, { optional = false, requestPath = null, search = '', referrer = null } = {}) => {
    const normalized = normalizeUrlPathname(rawPath);
    if (!normalized) {
      return;
    }
    if (isExcludedPath(normalized, exclude)) {
      return;
    }
    if (hasSkippedQueryParam(search)) {
      return;
    }
    const routeKey = normalizeRouteKey(normalized, search);
    if (seenKeys.has(routeKey)) {
      return;
    }
    seenKeys.add(routeKey);
    queue.push({
      pathname: normalized,
      search,
      routeKey,
      requestPath: requestPath ?? `${normalized}${search}`,
      optional,
      referrer,
    });
  };

  const enqueueLinks = (rawUrls, sourceUrl, { referrer, optional = false }) => {
    for (const rawUrl of rawUrls) {
      const link = resolveInternalUrl(rawUrl, sourceUrl, siteOrigin);
      if (link) {
        enqueue(link.pathname, { search: link.search, requestPath: link.requestPath, referrer, optional });
      }
    }
  };

  for (const seed of seeds) {
    enqueue(seed, { optional: false });
  }
  for (const seed of optionalSeeds) {
    enqueue(seed, { optional: true });
  }

  const processQueue = async ({ htmlAllowed = true } = {}) => {
    while (queue.length > 0) {
      const item = queue.shift();
      let currentRequestPath = item.requestPath;
      let currentPathname = item.pathname;
      let currentSearch = item.search;
      let response = null;
      let redirectTarget = null;
      let redirectStatus = null;
      let hops = 0;

      while (hops <= MAX_REDIRECT_HOPS) {
        try {
          response = await dispatch({ url: currentRequestPath, method: 'GET' });
        } catch (error) {
          if (!item.optional) {
            errors.push({
              path: item.routeKey,
              status: 500,
              message: error?.message ?? String(error),
              ...(item.referrer ? { referrer: item.referrer } : {}),
            });
          }
          response = null;
          break;
        }

        if (!REDIRECT_STATUSES.has(response.status)) {
          break;
        }

        const location = getHeader(response.headers, 'location');
        if (!location) {
          break;
        }

        const resolved = resolveInternalUrl(location, new URL(currentRequestPath, siteOrigin).href, siteOrigin);
        if (!resolved || isExcludedPath(resolved.pathname, exclude)) {
          redirectTarget = null;
          break;
        }

        redirectStatus = redirectStatus ?? response.status;
        redirectTarget = resolved;
        currentPathname = resolved.pathname;
        currentSearch = resolved.search;
        currentRequestPath = resolved.requestPath;
        hops++;
      }

      if (!response) {
        continue;
      }

      if (response.status >= 400) {
        if (!item.optional) {
          errors.push({
            path: item.routeKey,
            status: response.status,
            message: `HTTP ${response.status}`,
            ...(item.referrer ? { referrer: item.referrer } : {}),
          });
        }
        continue;
      }

      if (response.status < 200 || response.status >= 300) {
        continue;
      }

      const contentType = getHeader(response.headers, 'content-type') || 'application/octet-stream';
      const isHtml = isHtmlContentType(contentType);

      if (!htmlAllowed && isHtml) {
        continue;
      }

      // Optional non-HTML seeds (like /robots.txt or /sitemap.xml) that fall back to a catch-all HTML page should be skipped.
      if (item.optional && isHtml) {
        continue;
      }

      if (isHtml) {
        if (pagesCount >= maxPages) {
          if (!maxPagesReached) {
            maxPagesReached = true;
            warnings.push({ type: 'max-pages-reached', maxPages });
            log(`Reached --max-pages limit (${maxPages}); remaining HTML pages will be skipped.`);
          }
          continue;
        }
        pagesCount++;
      }

      const currentRouteKey = normalizeRouteKey(currentPathname, currentSearch);
      const outputPath = outputPathForUrlPath(currentPathname, contentType, currentSearch);
      if (!outputPath) {
        continue;
      }

      const body = response.body instanceof Uint8Array ? response.body : new Uint8Array(response.body ?? []);
      const finalSourceUrl = new URL(currentRequestPath, siteOrigin).href;

      if (!files.has(outputPath)) {
        files.set(outputPath, {
          body,
          contentType,
          sourcePath: currentRouteKey,
          sourceUrl: finalSourceUrl,
          isHtml,
        });
      }
      sourceToOutput.set(currentRouteKey, outputPath);
      if (!sourceToOutput.has(currentPathname)) {
        sourceToOutput.set(currentPathname, outputPath);
      }

      // If the original requested path redirected to a different internal path, emit a redirect stub and record it.
      if (redirectTarget && item.pathname !== currentPathname && isHtml) {
        redirects.push({ from: item.pathname, to: currentPathname, status: redirectStatus ?? 301 });
        const stubPath = outputPathForUrlPath(item.pathname, 'text/html');
        if (stubPath && stubPath !== outputPath && !files.has(stubPath)) {
          const stubHtml =
            `<!doctype html>\n<html><head><meta charset="utf-8">` +
            `<meta http-equiv="refresh" content="0; url=${escapeHtmlAttr(currentPathname)}">` +
            `<link rel="canonical" href="${escapeHtmlAttr(currentPathname)}">` +
            `</head><body><a href="${escapeHtmlAttr(currentPathname)}">Redirecting...</a></body></html>\n`;

          files.set(stubPath, {
            body: new TextEncoder().encode(stubHtml),
            contentType: 'text/html; charset=utf-8',
            sourcePath: item.pathname,
            sourceUrl: new URL(item.requestPath, siteOrigin).href,
            isHtml: true,
          });
          sourceToOutput.set(item.pathname, stubPath);
        }
      }

      // Discover links and assets from HTML, CSS, and XML responses.
      if (isHtml) {
        const text = new TextDecoder().decode(body);
        const postForms = text.match(/<form\b[^>]*method\s*=\s*["']?post["']?/gi);
        if (postForms && postForms.length > 0) {
          warnings.push({ type: 'dynamic-form', path: currentRouteKey, count: postForms.length });
        }
        enqueueLinks(htmlUrls(text), finalSourceUrl, { referrer: currentRouteKey });
      } else if (isCssContentType(contentType)) {
        enqueueLinks(cssUrls(new TextDecoder().decode(body)), finalSourceUrl, { referrer: currentRouteKey });
      } else if (isXmlContentType(contentType)) {
        enqueueLinks(xmlUrls(new TextDecoder().decode(body)), finalSourceUrl, { referrer: currentRouteKey });
      }
    }
  };

  await processQueue({ htmlAllowed: true });

  // Probe the CMS's native 404 page so static hosts (Cloudflare Pages, Spacefast, Netlify) serve 404.html.
  if (probe404 && !files.has('404.html')) {
    try {
      const notFoundRes = await dispatch({ url: NOT_FOUND_PROBE_PATH, method: 'GET' });
      const contentType = getHeader(notFoundRes.headers, 'content-type') || '';
      if (notFoundRes.status === 404 && isHtmlContentType(contentType) && notFoundRes.body?.length > 0) {
        const body = notFoundRes.body instanceof Uint8Array ? notFoundRes.body : new Uint8Array(notFoundRes.body);
        const probeUrl = new URL(NOT_FOUND_PROBE_PATH, siteOrigin).href;
        files.set('404.html', {
          body,
          contentType,
          sourcePath: '/404.html',
          sourceUrl: probeUrl,
          isHtml: true,
        });

        // Enqueue any CSS/image assets referenced only by the 404 page (without crawling extra HTML pages).
        const text = new TextDecoder().decode(body);
        enqueueLinks(htmlUrls(text), probeUrl, { referrer: '/404.html', optional: true });
        await processQueue({ htmlAllowed: false });
      }
    } catch {
      // Ignore 404 probe failures.
    }
  }

  // Resolve any file-vs-directory collisions before URL rewriting.
  resolveOutputCollisions(files, sourceToOutput);

  return { files, sourceToOutput, pagesCount, redirects, warnings, errors };
}
