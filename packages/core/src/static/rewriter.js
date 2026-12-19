// URL normalization, output path mapping, and HTML/CSS/XML URL rewriting for static exports.

import { posix } from 'node:path';

const SKIP_SCHEMES_RE = /^(?:mailto:|tel:|javascript:|data:|blob:|about:|#)/i;
const STATIC_ASSET_EXT_RE =
  /\.(?:css|js|mjs|cjs|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|eot|otf|mp4|webm|mp3|ogg|pdf|map|json|xml|txt|webmanifest)$/i;

const IGNORED_QUERY_PARAMS = new Set([
  's',
  'replytocom',
  'preview',
  'preview_id',
  'preview_nonce',
  'nonce',
  '_wpnonce',
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
]);

const SKIP_CRAWL_QUERY_PARAMS = new Set([
  's',
  'replytocom',
  'preview',
  'preview_id',
  'preview_nonce',
  'nonce',
  '_wpnonce',
]);

const CONTENT_QUERY_PARAMS = new Set([
  'page',
  'paged',
  'p',
  'id',
  'cat',
  'tag',
  'author',
  'm',
  'option',
  'view',
  'format',
]);

const CONTENT_TYPE_EXTENSIONS = {
  'application/rss+xml': '.xml',
  'application/atom+xml': '.xml',
  'application/xml': '.xml',
  'text/xml': '.xml',
  'application/json': '.json',
  'text/css': '.css',
  'application/javascript': '.js',
  'text/javascript': '.js',
  'text/plain': '.txt',
  'text/html': '.html',
};

const EXTENSIONLESS_INDEX_TYPES = new Set([
  'application/rss+xml',
  'application/atom+xml',
  'application/xml',
  'text/xml',
  'application/json',
]);

/**
 * Decodes common HTML entities found inside URL attributes (especially &amp;).
 */
export function decodeHtmlEntities(value) {
  if (typeof value !== 'string' || !value.includes('&')) {
    return value;
  }

  return value
    .replace(/&amp;/gi, '&')
    .replace(/&#38;/g, '&')
    .replace(/&#x26;/gi, '&');
}

/**
 * Returns true if the query string contains non-static/ephemeral parameters that should not be crawled.
 */
export function hasSkippedQueryParam(search = '') {
  if (!search) {
    return false;
  }

  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  for (const key of params.keys()) {
    if (SKIP_CRAWL_QUERY_PARAMS.has(key.toLowerCase())) {
      return true;
    }
  }

  return false;
}

/**
 * Returns sorted content-routing query parameters (strips cache-busters and tracking params).
 */
export function extractContentQueryParams(pathname, search = '') {
  if (!search || STATIC_ASSET_EXT_RE.test(pathname)) {
    return [];
  }

  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const kept = [];

  for (const [key, value] of params.entries()) {
    const lower = key.toLowerCase();
    if (lower.startsWith('utm_') || IGNORED_QUERY_PARAMS.has(lower)) {
      continue;
    }
    if (CONTENT_QUERY_PARAMS.has(lower) && value !== '') {
      kept.push([lower, value]);
    }
  }

  kept.sort(([a], [b]) => a.localeCompare(b));
  return kept;
}

/**
 * Builds a canonical deduplication key for a normalized pathname + optional content query string.
 */
export function normalizeRouteKey(pathname, search = '') {
  const kept = extractContentQueryParams(pathname, search);
  if (kept.length === 0) {
    return pathname;
  }

  const qs = new URLSearchParams(kept).toString();
  return `${pathname}?${qs}`;
}

/**
 * Validates and normalizes an optional --base-url (strips trailing slash).
 */
export function normalizeBaseUrl(baseUrl) {
  if (!baseUrl) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(String(baseUrl));
  } catch {
    throw new Error(`Invalid --base-url "${baseUrl}". Expected an absolute http:// or https:// URL.`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid --base-url "${baseUrl}". Only http:// and https:// protocols are supported.`);
  }

  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

/**
 * Returns true if the given Content-Type header represents an HTML document.
 */
export function isHtmlContentType(contentType = '') {
  const mediaType = String(contentType).split(';')[0].trim().toLowerCase();
  return mediaType === 'text/html' || mediaType === 'application/xhtml+xml';
}

/**
 * Returns true if the given Content-Type header represents CSS.
 */
export function isCssContentType(contentType = '') {
  const mediaType = String(contentType).split(';')[0].trim().toLowerCase();
  return mediaType === 'text/css';
}

/**
 * Returns true if the given Content-Type header represents XML (sitemaps, RSS, Atom).
 */
export function isXmlContentType(contentType = '') {
  const mediaType = String(contentType).split(';')[0].trim().toLowerCase();
  return (
    mediaType === 'application/xml' ||
    mediaType === 'text/xml' ||
    mediaType === 'application/rss+xml' ||
    mediaType === 'application/atom+xml'
  );
}

/**
 * Infers a safe static file extension from a Content-Type header.
 */
export function extensionForContentType(contentType = '') {
  const mediaType = String(contentType).split(';')[0].trim().toLowerCase();
  return CONTENT_TYPE_EXTENSIONS[mediaType] ?? '.bin';
}

/**
 * Normalizes a URL pathname to a safe, leading-slash POSIX path without traversal segments.
 * Returns null if the path is unsafe.
 */
export function normalizeUrlPathname(rawPath) {
  let pathname = String(rawPath || '/');
  const qIdx = pathname.indexOf('?');
  if (qIdx !== -1) {
    pathname = pathname.slice(0, qIdx);
  }
  const hIdx = pathname.indexOf('#');
  if (hIdx !== -1) {
    pathname = pathname.slice(0, hIdx);
  }

  if (pathname.includes('\0') || pathname.includes('\\')) {
    return null;
  }

  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    decoded = pathname;
  }

  if (decoded.includes('\0') || decoded.includes('\\')) {
    return null;
  }

  const normalized = posix.normalize(decoded.startsWith('/') ? decoded : `/${decoded}`);
  const segments = normalized.split('/');

  if (segments.includes('..')) {
    return null;
  }

  return normalized;
}

function sanitizeQuerySlugSegment(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'q';
}

/**
 * Maps a URL pathname + Content-Type (+ optional query string) to a relative static output file path.
 */
export function outputPathForUrlPath(urlPath, contentType = 'text/html', search = '') {
  const normalized = normalizeUrlPathname(urlPath);
  if (!normalized) {
    return null;
  }

  const trimmed = normalized.replace(/^\/+/, '').replace(/\/+$/, '');
  const contentParams = extractContentQueryParams(normalized, search);
  const querySlug = contentParams.length > 0
    ? contentParams.map(([k, v]) => `${sanitizeQuerySlugSegment(k)}-${sanitizeQuerySlugSegment(v)}`).join('--')
    : null;

  if (isHtmlContentType(contentType)) {
    if (!trimmed || trimmed === 'index.php' || trimmed === 'index.html' || trimmed === 'index.htm') {
      return querySlug ? `${querySlug}/index.html` : 'index.html';
    }

    if (querySlug) {
      const base = trimmed.replace(/\.html?$/i, '');
      return `${base}/${querySlug}/index.html`;
    }

    if (/\.html?$/i.test(trimmed)) {
      return trimmed;
    }

    return `${trimmed}/index.html`;
  }

  if (!trimmed) {
    return `index${extensionForContentType(contentType)}`;
  }

  const mediaType = String(contentType).split(';')[0].trim().toLowerCase();

  // Avoid emitting raw .php files (e.g. Joomla's /index.php?format=feed&type=rss), which also
  // collide with /index.php/<sef-path> directories on disk.
  if (/\.php$/i.test(trimmed)) {
    const ext = CONTENT_TYPE_EXTENSIONS[mediaType] ?? '.bin';
    const base = trimmed.replace(/\.php$/i, '');
    return querySlug ? `${base}-${querySlug}${ext}` : `${base}${ext}`;
  }

  // Map extensionless XML/RSS/Atom/JSON endpoints (e.g. WordPress /feed and /feed/comments)
  // to <path>/index.<ext> so they never collide with nested routes.
  if (!posix.extname(trimmed) && EXTENSIONLESS_INDEX_TYPES.has(mediaType)) {
    const ext = CONTENT_TYPE_EXTENSIONS[mediaType] ?? '.xml';
    return `${trimmed}/index${ext}`;
  }

  return trimmed;
}

/**
 * Rewrites a single raw URL reference (from HTML/CSS/XML) according to urlMode ('relative' or 'base-url').
 */
export function rewriteUrl(
  rawUrl,
  {
    currentOutputPath, currentSourceUrl, siteOrigin, baseUrl = null, urlMode = 'relative',
    sourceToOutput = new Map(), requireMappedPath = false,
  }
) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return rawUrl;
  }

  const trimmed = decodeHtmlEntities(rawUrl).trim();
  if (!trimmed || SKIP_SCHEMES_RE.test(trimmed)) {
    return rawUrl;
  }

  let resolved;
  try {
    resolved = new URL(trimmed, currentSourceUrl);
  } catch {
    return rawUrl;
  }

  // Leave external origins untouched.
  if (resolved.origin !== siteOrigin) {
    return rawUrl;
  }

  const normalizedPathname = normalizeUrlPathname(resolved.pathname);
  if (!normalizedPathname) {
    return rawUrl;
  }

  const routeKey = normalizeRouteKey(normalizedPathname, resolved.search);
  const withoutTrailingSlash = normalizedPathname.length > 1 ? normalizedPathname.replace(/\/+$/, '') : normalizedPathname;
  const withTrailingSlash = withoutTrailingSlash === '/' ? '/' : `${withoutTrailingSlash}/`;

  let targetOutputPath =
    sourceToOutput.get(routeKey) ??
    sourceToOutput.get(normalizedPathname) ??
    sourceToOutput.get(withoutTrailingSlash) ??
    sourceToOutput.get(withTrailingSlash) ??
    null;

  if (!targetOutputPath) {
    if (requireMappedPath) return rawUrl;
    const cleanRel = withoutTrailingSlash.replace(/^\/+/, '');
    if (!cleanRel) {
      targetOutputPath = 'index.html';
    } else if (posix.extname(cleanRel)) {
      targetOutputPath = cleanRel;
    } else {
      targetOutputPath = `${cleanRel}/index.html`;
    }
  }

  const hash = resolved.hash || '';

  if (urlMode === 'base-url' && baseUrl) {
    if (targetOutputPath === 'index.html') {
      return `${baseUrl}/${hash}`;
    }
    if (targetOutputPath.endsWith('/index.html')) {
      return `${baseUrl}/${targetOutputPath.slice(0, -'index.html'.length)}${hash}`;
    }
    return `${baseUrl}/${targetOutputPath}${hash}`;
  }

  // Relative mode: compute POSIX relative path from the current output file's directory.
  const fromDir = posix.dirname(currentOutputPath);
  const rel = posix.relative(fromDir === '.' ? '' : fromDir, targetOutputPath);
  return `${rel || 'index.html'}${hash}`;
}

/**
 * Rewrites url(...), @import, and sourceURL comments in CSS content.
 */
export function rewriteCss(css, context) {
  let out = css.replace(/url\(\s*(["']?)([^)"']+)\1\s*\)/gi, (match, quote, url) => {
    const rewritten = rewriteUrl(url, context);
    if (rewritten === url) {
      return match;
    }
    return `url(${quote}${rewritten}${quote})`;
  });

  out = out.replace(/(@import\s+)(["'])([^"']+)\2/gi, (match, prefix, quote, url) => {
    const rewritten = rewriteUrl(url, context);
    if (rewritten === url) {
      return match;
    }
    return `${prefix}${quote}${rewritten}${quote}`;
  });

  // Rewrite CSS sourceURL / sourceMappingURL comments (e.g. WordPress inline block styles).
  out = out.replace(/(\/\*#\s*source(?:Mapping)?URL=)(\S+)(\s*\*\/)/gi, (match, prefix, url, suffix) => {
    const rewritten = rewriteUrl(url, context);
    if (rewritten === url) {
      return match;
    }
    return `${prefix}${rewritten}${suffix}`;
  });

  return out;
}

/**
 * Rewrites srcset / data-srcset attribute values ("url1 1x, url2 2x").
 */
function rewriteSrcset(srcsetValue, context) {
  return srcsetValue
    .split(',')
    .map((candidate) => {
      const trimmed = candidate.trim();
      if (!trimmed) {
        return trimmed;
      }
      const parts = trimmed.split(/\s+/);
      const rewritten = rewriteUrl(parts[0], context);
      parts[0] = rewritten;
      return parts.join(' ');
    })
    .join(', ');
}

/**
 * Rewrites internal URLs in a <script type="importmap"> JSON payload.
 */
function rewriteImportMap(jsonText, context) {
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return jsonText;
  }

  let changed = false;
  const rewriteMapObj = (obj) => {
    if (!obj || typeof obj !== 'object') {
      return;
    }
    for (const [key, value] of Object.entries(obj)) {
      if (typeof value === 'string') {
        const rewritten = rewriteUrl(value, context);
        if (rewritten !== value) {
          obj[key] = rewritten;
          changed = true;
        }
      }
    }
  };

  rewriteMapObj(parsed.imports);
  if (parsed.scopes && typeof parsed.scopes === 'object') {
    for (const scopeMap of Object.values(parsed.scopes)) {
      rewriteMapObj(scopeMap);
    }
  }

  return changed ? JSON.stringify(parsed) : jsonText;
}

/**
 * Rewrites internal URLs in an HTML document.
 */
export function rewriteHtml(html, context) {
  let out = html;

  // Handle <base href="..."> (Joomla/TYPO3): remove in relative mode, rewrite to baseUrl/ in base-url mode.
  out = out.replace(/<base\b([^>]*)\bhref\s*=\s*(["'])([^"']*)\2([^>]*)>/gi, (match, before, quote, href, after) => {
    let resolved;
    try {
      resolved = new URL(decodeHtmlEntities(href).trim(), context.currentSourceUrl);
    } catch {
      return match;
    }

    if (resolved.origin !== context.siteOrigin) {
      return match;
    }

    if (context.urlMode === 'base-url' && context.baseUrl) {
      return `<base${before}href=${quote}${context.baseUrl}/${quote}${after}>`;
    }

    return '';
  });

  // The crawler skips form actions. Only point GET forms at pages we actually exported.
  out = out.replace(/<form\b[^>]*>/gi, (form) => {
    if (/\smethod\s*=\s*["']?(?:post|dialog)\b/i.test(form)) return form;
    return form.replace(/(\saction\s*=\s*)(["'])(https?:\/\/[^"']+)\2/i, (match, prefix, quote, url) => {
      const action = rewriteUrl(url, { ...context, requireMappedPath: true });
      return `${prefix}${quote}${action}${quote}`;
    });
  });

  // Rewrite standard + lazy-load + SVG URL attributes.
  out = out.replace(
    /(\s(?:href|src|poster|data|data-src|data-bg|data-background|xlink:href)\s*=\s*)(["'])([^"']*)\2/gi,
    (match, prefix, quote, value) => {
      const rewritten = rewriteUrl(value, context);
      if (rewritten === value) {
        return match;
      }
      return `${prefix}${quote}${rewritten}${quote}`;
    }
  );

  // Rewrite srcset and data-srcset attributes.
  out = out.replace(/(\s(?:srcset|data-srcset)\s*=\s*)(["'])([^"']*)\2/gi, (match, prefix, quote, value) => {
    const rewritten = rewriteSrcset(value, context);
    if (rewritten === value) {
      return match;
    }
    return `${prefix}${quote}${rewritten}${quote}`;
  });

  // Rewrite <meta http-equiv="refresh" content="0; url=...">
  out = out.replace(
    /(<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*)(["'])([^"']*)\2/gi,
    (match, prefix, quote, content) => {
      const updated = content.replace(/(url\s*=\s*)([^;\s]+)/i, (m, uPrefix, url) => {
        const rewritten = rewriteUrl(url, context);
        return `${uPrefix}${rewritten}`;
      });
      return `${prefix}${quote}${updated}${quote}`;
    }
  );

  // Rewrite internal references inside <meta> tags (og:url, og:image, twitter:image).
  if (context.siteOrigin) {
    out = out.replace(
      /(<meta\b[^>]*content\s*=\s*)(["'])(https?:\/\/[^"']+)\2/gi,
      (match, prefix, quote, value) => {
        if (!value.startsWith(context.siteOrigin)) {
          return match;
        }
        const rewritten = rewriteUrl(value, context);
        return `${prefix}${quote}${rewritten}${quote}`;
      }
    );

    out = out.replace(
      /(<meta\b[^>]*(?:property|name)\s*=\s*["'](?:og:image|og:url|twitter:image)["'][^>]*content\s*=\s*)(["'])(\/[^"']*)\2/gi,
      (match, prefix, quote, value) => {
        const rewritten = rewriteUrl(value, context);
        return `${prefix}${quote}${rewritten}${quote}`;
      }
    );
  }

  // Rewrite inline style="...url(...)..." and style='...url(...)...' attributes.
  out = out.replace(/(\sstyle\s*=\s*)"([^"]*url\([^"]*)"/gi, (match, prefix, styleBody) => {
    return `${prefix}"${rewriteCss(styleBody, context)}"`;
  });
  out = out.replace(/(\sstyle\s*=\s*)'([^']*url\([^']*)'/gi, (match, prefix, styleBody) => {
    return `${prefix}'${rewriteCss(styleBody, context)}'`;
  });

  // Rewrite <style>...</style> blocks.
  out = out.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (match, open, cssBody, close) => {
    return `${open}${rewriteCss(cssBody, context)}${close}`;
  });

  // Rewrite <script type="importmap">...</script> blocks (used by Joomla 5/6 and modern ES module themes).
  out = out.replace(
    /(<script\b[^>]*type\s*=\s*["']importmap["'][^>]*>)([\s\S]*?)(<\/script>)/gi,
    (match, open, jsonBody, close) => {
      return `${open}${rewriteImportMap(jsonBody, context)}${close}`;
    }
  );

  // Rewrite raw and JSON-escaped siteOrigin references inside <script> blocks (e.g. JSON-LD, CMS config).
  if (context.siteOrigin) {
    const replacement = context.urlMode === 'base-url' && context.baseUrl ? context.baseUrl : '';
    const escapedOrigin = context.siteOrigin.replaceAll('/', '\\/');
    const escapedReplacement = replacement.replaceAll('/', '\\/');

    out = out.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi, (match, open, scriptBody, close) => {
      if (!scriptBody.includes(context.siteOrigin) && !scriptBody.includes(escapedOrigin)) {
        return match;
      }
      const updated = scriptBody
        .replaceAll(context.siteOrigin, replacement)
        .replaceAll(escapedOrigin, escapedReplacement);
      return `${open}${updated}${close}`;
    });
  }

  return out;
}

/**
 * Rewrites internal URLs in XML files (sitemap.xml <loc>, RSS/Atom <link>, href attributes).
 */
export function rewriteXml(xml, context) {
  let out = xml.replace(/(<loc>)([^<]+)(<\/loc>)/gi, (match, open, url, close) => {
    const rewritten = rewriteUrl(url.trim(), context);
    return `${open}${rewritten}${close}`;
  });

  out = out.replace(/(\shref\s*=\s*)(["'])([^"']*)\2/gi, (match, prefix, quote, value) => {
    const rewritten = rewriteUrl(value, context);
    if (rewritten === value) {
      return match;
    }
    return `${prefix}${quote}${rewritten}${quote}`;
  });

  return out;
}
