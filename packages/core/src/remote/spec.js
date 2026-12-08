// Remote mount URI parsing, validation, and canonical formatting.

import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { EXIT_CODES, PlaygroundError } from '../errors.js';
import { listRemoteProviders } from './registry.js';

const BUILTIN_SCHEME_ALIASES = Object.freeze({
  spacefast: 'spacefast',
  sf: 'spacefast',
  file: 'file',
});

const SECRET_QUERY_KEYS = new Set([
  'token',
  'api_key',
  'apikey',
  'api-key',
  'claim_token',
  'claim-token',
  'secret',
  'password',
  'auth',
  'access_token',
  'access-token',
]);

const SPACEFAST_HOST_RE = /^([a-z0-9][a-z0-9-]*)\.spacefast\.app$/i;
const VALID_BRANCH_RE = /^[a-zA-Z0-9._/-]+$/;

function invalidRemoteMount(message, suggestions = []) {
  return new PlaygroundError(message, {
    code: 'invalid_remote_mount',
    exitCode: EXIT_CODES.VALIDATION,
    suggestions,
  });
}

function normalizeBranch(rawBranch, defaultBranch = 'main') {
  const candidate = rawBranch !== undefined && rawBranch !== null && rawBranch !== ''
    ? String(rawBranch).trim()
    : String(defaultBranch || 'main').trim();

  if (!candidate) {
    throw invalidRemoteMount('Remote branch name cannot be empty.');
  }
  if (
    candidate.startsWith('/') ||
    candidate.endsWith('/') ||
    candidate.includes('..') ||
    candidate.includes('//') ||
    !VALID_BRANCH_RE.test(candidate)
  ) {
    throw invalidRemoteMount(`Invalid remote branch name "${candidate}".`, [
      'Use alphanumeric characters, dots, underscores, hyphens, or slashes (without "..").',
    ]);
  }
  return candidate;
}

function normalizePrefix(rawPrefix) {
  if (!rawPrefix) {
    return '';
  }
  const stripped = String(rawPrefix).replace(/^\/+|\/+$/g, '');
  if (!stripped) {
    return '';
  }
  const segments = stripped.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('\\') || seg.includes('\0')) {
      throw invalidRemoteMount(`Invalid remote prefix "${rawPrefix}".`, [
        'Prefixes must be clean relative paths without "." or ".." segments.',
      ]);
    }
  }
  return segments.join('/');
}

function parseSearchParams(searchParams) {
  const params = {};
  for (const [key, value] of searchParams.entries()) {
    params[key] = value;
  }
  return params;
}

function resolveSchemeProvider(scheme, providers) {
  const lower = scheme.toLowerCase();
  if (providers) {
    for (const provider of providers) {
      if (provider.name.toLowerCase() === lower) {
        return provider.name;
      }
      if (Array.isArray(provider.schemes) && provider.schemes.some((s) => s.toLowerCase() === lower)) {
        return provider.name;
      }
    }
  }
  return BUILTIN_SCHEME_ALIASES[lower] ?? null;
}

function matchHttpUrl(url, providers) {
  if (providers) {
    for (const provider of providers) {
      if (typeof provider.matchUrl === 'function') {
        const matched = provider.matchUrl(url);
        if (matched) {
          return { provider: provider.name, ...matched };
        }
      }
    }
  }

  // Built-in Spacefast HTTPS URL fallback when no explicit provider list is passed.
  if (url.protocol === 'https:') {
    const match = SPACEFAST_HOST_RE.exec(url.hostname);
    if (match) {
      return {
        provider: 'spacefast',
        target: match[1].toLowerCase(),
        prefix: decodeURIComponent(url.pathname),
        branch: url.hash ? decodeURIComponent(url.hash.slice(1)) : undefined,
        params: parseSearchParams(url.searchParams),
      };
    }
  }

  return null;
}

function parseFileUri(raw, defaultBranch) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw invalidRemoteMount(`Malformed file:// remote URI "${raw}".`, [
      'Use file:///absolute/path[#branch] or file://./relative/path[#branch].',
    ]);
  }

  const branch = normalizeBranch(url.hash ? decodeURIComponent(url.hash.slice(1)) : undefined, defaultBranch);
  const params = parseSearchParams(url.searchParams);

  let target;
  if (url.hostname && url.hostname !== 'localhost') {
    // Support relative forms such as file://./tmp/remote or file://relative/path
    const combined = `${decodeURIComponent(url.hostname)}${decodeURIComponent(url.pathname)}`;
    if (!combined || combined === '/') {
      throw invalidRemoteMount(`Missing path in file:// remote URI "${raw}".`);
    }
    target = resolve(combined);
  } else {
    const cleanUrl = new URL(url.href);
    cleanUrl.search = '';
    cleanUrl.hash = '';
    let fsPath;
    try {
      fsPath = fileURLToPath(cleanUrl);
    } catch {
      throw invalidRemoteMount(`Invalid file:// remote path in "${raw}".`);
    }
    if (!fsPath || fsPath === '/') {
      throw invalidRemoteMount(`Missing path in file:// remote URI "${raw}".`);
    }
    target = resolve(fsPath);
  }

  const prefix = params.prefix ? normalizePrefix(params.prefix) : '';
  if (params.prefix !== undefined) {
    delete params.prefix;
  }

  return {
    raw,
    provider: 'file',
    target,
    prefix,
    branch,
    params,
  };
}

/**
 * Parses and validates a remote mount specification at the system boundary.
 *
 * Supported forms:
 * - spacefast://<space>[/<prefix>][?team=x&access=y][#<branch>]
 * - sf://<space>[/<prefix>][?team=x&access=y][#<branch>]
 * - https://<slug>.spacefast.app[/<prefix>][?team=x&access=y][#<branch>]
 * - file://<path>[#<branch>]
 * - <custom-scheme>://<target>[/<prefix>][?...][#<branch>] for registered providers
 *
 * @param {string} raw
 * @param {{ defaultBranch?: string, providers?: Iterable<object> }} [options]
 * @returns {{ raw: string, provider: string, target: string, prefix: string, branch: string, params: Record<string, string> }}
 */
export function parseRemoteMountSpec(raw, { defaultBranch = 'main', providers = undefined } = {}) {
  const effectiveProviders = providers ?? listRemoteProviders();
  if (typeof raw !== 'string' || !raw.trim()) {
    throw invalidRemoteMount('Remote mount specification must be a non-empty URI string.', [
      'Example: spacefast://my-site#main or file:///tmp/cms-remote#main',
    ]);
  }

  const trimmed = raw.trim();
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed);
  if (!schemeMatch) {
    throw invalidRemoteMount(`Invalid remote mount URI "${trimmed}": missing scheme.`, [
      'Use spacefast://<space>[/<prefix>][#<branch>], sf://<space>, https://<slug>.spacefast.app, or file://<path>.',
    ]);
  }

  const scheme = schemeMatch[1].toLowerCase();

  if (scheme === 'file') {
    return parseFileUri(trimmed, defaultBranch);
  }

  if (scheme === 'https' || scheme === 'http') {
    let url;
    try {
      url = new URL(trimmed);
    } catch {
      throw invalidRemoteMount(`Malformed URL "${trimmed}".`);
    }

    const matched = matchHttpUrl(url, effectiveProviders);
    if (!matched || !matched.target) {
      throw invalidRemoteMount(`Unsupported remote URL "${trimmed}".`, [
        'Supported URLs include https://<slug>.spacefast.app[/<prefix>][#<branch>].',
      ]);
    }

    return {
      raw: trimmed,
      provider: matched.provider,
      target: String(matched.target),
      prefix: normalizePrefix(matched.prefix),
      branch: normalizeBranch(matched.branch, defaultBranch),
      params: matched.params ? { ...matched.params } : {},
    };
  }

  const provider = resolveSchemeProvider(scheme, effectiveProviders);
  if (!provider) {
    const known = new Set(['spacefast', 'sf', 'file']);
    if (effectiveProviders) {
      for (const p of effectiveProviders) {
        known.add(p.name);
        for (const s of p.schemes ?? []) {
          known.add(s);
        }
      }
    }
    throw invalidRemoteMount(`Unknown remote provider scheme "${scheme}://".`, [
      `Registered schemes: ${Array.from(known).sort().join(', ')}.`,
    ]);
  }

  // Parse `<scheme>://<target>[/<prefix>][?query][#branch]`.
  // Use a placeholder http URL only for query/hash/path splitting while preserving case-sensitive target.
  const afterScheme = trimmed.slice(schemeMatch[0].length);
  const hashIdx = afterScheme.indexOf('#');
  const withoutHash = hashIdx === -1 ? afterScheme : afterScheme.slice(0, hashIdx);
  const rawBranch = hashIdx === -1 ? undefined : decodeURIComponent(afterScheme.slice(hashIdx + 1));

  const queryIdx = withoutHash.indexOf('?');
  const authorityAndPath = queryIdx === -1 ? withoutHash : withoutHash.slice(0, queryIdx);
  const rawQuery = queryIdx === -1 ? '' : withoutHash.slice(queryIdx + 1);

  const slashIdx = authorityAndPath.indexOf('/');
  const target = decodeURIComponent(
    slashIdx === -1 ? authorityAndPath : authorityAndPath.slice(0, slashIdx)
  ).trim();
  const rawPrefix = slashIdx === -1 ? '' : decodeURIComponent(authorityAndPath.slice(slashIdx + 1));

  if (!target || target === '.' || target === '..' || target.includes('\0')) {
    throw invalidRemoteMount(`Missing or invalid target in remote URI "${trimmed}".`, [
      `Expected ${scheme}://<target>[/<prefix>][#<branch>].`,
    ]);
  }

  const params = rawQuery ? parseSearchParams(new URLSearchParams(rawQuery)) : {};
  const prefix = normalizePrefix(rawPrefix);
  const branch = normalizeBranch(rawBranch, defaultBranch);

  return {
    raw: trimmed,
    provider,
    target,
    prefix,
    branch,
    params,
  };
}

/**
 * Formats a RemoteLocation back into a canonical URI string, stripping any secret query parameters.
 *
 * @param {{ provider: string, target: string, prefix?: string, branch?: string, params?: Record<string, string> }} location
 * @returns {string}
 */
export function formatRemoteLocation(location) {
  const provider = String(location.provider);
  const target = String(location.target);
  const prefix = location.prefix ? normalizePrefix(location.prefix) : '';
  const branch = location.branch ? String(location.branch) : 'main';

  const safeParams = new URLSearchParams();
  if (location.params && typeof location.params === 'object') {
    for (const key of Object.keys(location.params).sort()) {
      if (SECRET_QUERY_KEYS.has(key.toLowerCase())) {
        continue;
      }
      const value = location.params[key];
      if (value !== undefined && value !== null && value !== '') {
        safeParams.set(key, String(value));
      }
    }
  }

  if (provider === 'file') {
    if (prefix) {
      safeParams.set('prefix', prefix);
    }
    const query = safeParams.toString();
    return `file://${target}${query ? `?${query}` : ''}#${branch}`;
  }

  const query = safeParams.toString();
  const pathPart = prefix ? `/${prefix}` : '';
  return `${provider}://${target}${pathPart}${query ? `?${query}` : ''}#${branch}`;
}
