// One-shot HTTP verification command (`cms-playground fetch [path]`) for smoke-testing CMS routes.

import { STATUS_CODES } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { EXIT_CODES, PlaygroundError } from '@cms-playground/core/errors';
import { startPlayground } from '@cms-playground/core/server';

const PHP_ERROR_REGEX =
  /(?:^|\b)(?:Fatal error|Parse error|Warning|Notice|Deprecated|Uncaught [A-Za-z0-9_\\]+):\s*.+/gm;
const MAX_REDIRECTS = 10;

function normalizeHeaders(rawHeaders = {}) {
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
  }
  return out;
}

async function dispatchWithRedirects(instance, initialPath, { method = 'GET', headers: requestHeaders = {}, body = null } = {}) {
  const origin = new URL(instance.url);
  let currentPath = initialPath;
  let currentMethod = method;
  let currentBody = body;

  for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
    const canSendBody = !['GET', 'HEAD'].includes(currentMethod) && currentBody !== null && currentBody !== undefined;
    const dispatched = await instance.dispatch({
      url: currentPath,
      method: currentMethod,
      headers: { host: origin.host, ...requestHeaders },
      ...(canSendBody
        ? { body: typeof currentBody === 'string' ? Buffer.from(currentBody, 'utf8') : currentBody }
        : {}),
    });
    const headers = normalizeHeaders(dispatched.headers);
    const isRedirect =
      [301, 302, 303, 307, 308].includes(dispatched.status) && typeof headers.location === 'string' && headers.location.length > 0;

    if (!isRedirect || hops === MAX_REDIRECTS) {
      return {
        status: dispatched.status,
        statusText: STATUS_CODES[dispatched.status] ?? '',
        headers,
        rawBytes: Buffer.from(dispatched.body ?? []),
      };
    }

    const nextUrl = new URL(headers.location, `${origin.origin}${currentPath}`);
    if (nextUrl.origin !== origin.origin) {
      return {
        status: dispatched.status,
        statusText: STATUS_CODES[dispatched.status] ?? '',
        headers,
        rawBytes: Buffer.from(dispatched.body ?? []),
      };
    }
    if (dispatched.status === 303 || ((dispatched.status === 301 || dispatched.status === 302) && currentMethod === 'POST')) {
      currentMethod = 'GET';
      currentBody = null;
    }
    currentPath = `${nextUrl.pathname}${nextUrl.search}`;
  }
}

/**
 * Extracts unique PHP warning/fatal/parse/notice/uncaught error lines from response text.
 */
export function extractPhpErrors(text) {
  if (!text) {
    return [];
  }
  const matches = text.match(PHP_ERROR_REGEX) ?? [];
  return Array.from(new Set(matches.map((line) => line.trim())));
}

function decodeBasicHtmlEntities(text) {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/g, "'");
}

/**
 * Extracts `<title>` and a bounded plain-text excerpt from an HTML/text response body.
 */
export function summarizeHtmlBody(bodyText, { maxExcerptChars = 400 } = {}) {
  const raw = String(bodyText ?? '');
  const titleMatch = raw.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch
    ? decodeBasicHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() || null
    : null;

  const stripped = decodeBasicHtmlEntities(
    raw
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();

  const excerpt =
    stripped.length > maxExcerptChars
      ? `${stripped.slice(0, maxExcerptChars).trimEnd()}...`
      : stripped;

  return { title, excerpt };
}

/**
 * Boots an ephemeral PHP-WASM instance on port 0, fetches `[path]`, optionally writes `--output`,
 * enforces `--verify-status` / `--fail-on-php-error`, and tears down the instance cleanly.
 */
export async function fetchPlaygroundPage({
  adapter,
  path = '/',
  method = 'GET',
  requestHeaders = {},
  requestBody = null,
  version = null,
  phpVersion = null,
  site = null,
  reset = false,
  mountsBeforeInstall = [],
  mounts = [],
  autoMount = null,
  blueprintSource = null,
  verbosity = 'normal',
  quiet = false,
  showStatus = false,
  showHeaders = false,
  showBody = false,
  summary = false,
  outputPath = null,
  verifyStatus = null,
  failOnPhpError = false,
  log = (msg) => console.error(msg),
  startPlaygroundImpl = startPlayground,
  fetchImpl = globalThis.fetch,
}) {
  const normalizedPath =
    typeof path === 'string' && path.length > 0
      ? (path.startsWith('/') ? path : `/${path}`)
      : '/';
  const normalizedMethod = String(method || 'GET').toUpperCase();
  const sanitizedHeaders = Object.fromEntries(
    Object.entries(requestHeaders ?? {}).map(([k, v]) => [String(k).toLowerCase(), String(v)])
  );

  const useInProcessDispatch = startPlaygroundImpl === startPlayground && fetchImpl === globalThis.fetch;

  const instance = await startPlaygroundImpl({
    adapter,
    version,
    phpVersion,
    port: useInProcessDispatch ? 8790 : 0,
    host: '127.0.0.1',
    ...(useInProcessDispatch ? { listen: false } : {}),
    site,
    reset,
    mountsBeforeInstall,
    mounts,
    autoMount,
    blueprintSource,
    verbosity,
    quiet,
    log,
  });

  try {
    let status;
    let statusText;
    let rawBytes;
    let headers;

    if (useInProcessDispatch && typeof instance.dispatch === 'function') {
      ({ status, statusText, rawBytes, headers } = await dispatchWithRedirects(instance, normalizedPath, {
        method: normalizedMethod,
        headers: sanitizedHeaders,
        body: requestBody,
      }));
    } else {
      const canSendBody =
        !['GET', 'HEAD'].includes(normalizedMethod) && requestBody !== null && requestBody !== undefined;
      const res = await fetchImpl(`${instance.url}${normalizedPath}`, {
        method: normalizedMethod,
        ...(Object.keys(sanitizedHeaders).length > 0 ? { headers: sanitizedHeaders } : {}),
        ...(canSendBody ? { body: requestBody } : {}),
      });
      status = res.status;
      statusText = res.statusText;
      rawBytes = Buffer.from(await res.arrayBuffer());
      headers = Object.fromEntries(res.headers.entries());
    }

    const bodyText = rawBytes.toString('utf8');
    const phpErrors = extractPhpErrors(bodyText);
    const bodySummary = summary ? summarizeHtmlBody(bodyText) : null;

    if (outputPath) {
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, rawBytes);
    }

    const result = {
      cms: adapter.name,
      version: instance.version,
      phpVersion: instance.phpVersion,
      path: normalizedPath,
      ...(normalizedMethod !== 'GET' ? { method: normalizedMethod } : {}),
      status,
      statusText,
      ...(showHeaders ? { headers } : {}),
      bytes: rawBytes.length,
      ...(showBody ? { body: bodyText } : {}),
      ...(bodySummary ? { title: bodySummary.title, excerpt: bodySummary.excerpt } : {}),
      ...(outputPath ? { output: outputPath } : {}),
      phpErrors,
    };

    if (verifyStatus !== null && status !== verifyStatus) {
      throw new PlaygroundError(
        `HTTP status verification failed for ${normalizedPath}: expected ${verifyStatus}, got ${status} ${statusText}`.trim(),
        {
          code: 'fetch_status_mismatch',
          exitCode: EXIT_CODES.UNKNOWN,
          retryable: false,
          suggestions: [
            `Inspect the route with --headers or --output=./response.html to see why ${normalizedPath} returned HTTP ${status}.`,
          ],
        }
      );
    }

    if (failOnPhpError && phpErrors.length > 0) {
      throw new PlaygroundError(
        `Detected ${phpErrors.length} PHP error(s) on ${normalizedPath}: ${phpErrors[0]}`,
        {
          code: 'php_error_detected',
          exitCode: EXIT_CODES.UNKNOWN,
          retryable: false,
          suggestions: [
            'Fix the reported PHP error(s) or inspect the full response with --output=./response.html.',
          ],
        }
      );
    }

    return { result, bodyText, showStatus, showHeaders, showBody };
  } finally {
    await instance.close();
  }
}
