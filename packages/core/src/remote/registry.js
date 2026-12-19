// Pluggable remote state provider registry (e.g. 'file', 'spacefast').

import { EXIT_CODES, PlaygroundError } from '../errors.js';
import { parseRemoteMountSpec } from './spec.js';

const providers = new Map();
const schemeIndex = new Map();

/**
 * Registers a remote state provider.
 *
 * @param {object} provider
 * @param {string} provider.name         Canonical provider name (e.g. 'spacefast', 'file')
 * @param {string} [provider.label]      Human-readable provider label
 * @param {string[]} [provider.schemes]  URI schemes handled by this provider
 * @param {Function} [provider.matchUrl] Optional URL matcher for https:// URLs
 * @param {Function} provider.readManifest
 * @param {Function} provider.pull
 * @param {Function} provider.push
 */
export function registerRemoteProvider(provider) {
  if (
    !provider?.name ||
    typeof provider.readManifest !== 'function' ||
    typeof provider.pull !== 'function' ||
    typeof provider.push !== 'function'
  ) {
    throw new Error(`Invalid remote provider: ${provider?.name ?? '(unnamed)'}`);
  }

  const canonical = String(provider.name).toLowerCase();
  providers.set(canonical, provider);

  const schemes = new Set([canonical, ...(provider.schemes ?? []).map((s) => String(s).toLowerCase())]);
  for (const scheme of schemes) {
    schemeIndex.set(scheme, canonical);
  }

  return provider;
}

/**
 * Removes a registered remote provider and all of its scheme mappings.
 */
export function unregisterRemoteProvider(name) {
  const canonical = schemeIndex.get(String(name).toLowerCase()) ?? String(name).toLowerCase();
  const removed = providers.delete(canonical);

  for (const [scheme, target] of schemeIndex.entries()) {
    if (target === canonical) {
      schemeIndex.delete(scheme);
    }
  }

  return removed;
}

/**
 * Looks up a registered remote provider by canonical name or scheme.
 */
export function getRemoteProvider(nameOrScheme) {
  if (!nameOrScheme) {
    return null;
  }
  const canonical = schemeIndex.get(String(nameOrScheme).toLowerCase());
  return canonical ? providers.get(canonical) ?? null : null;
}

/**
 * Returns all registered remote providers.
 */
export function listRemoteProviders() {
  return Array.from(providers.values());
}

/**
 * Resolves a raw URI string or parsed RemoteLocation to its registered provider and normalized location.
 *
 * @param {string|object} rawOrLocation
 * @param {{ defaultBranch?: string }} [opts]
 * @returns {{ provider: object, location: object }}
 */
export function resolveRemoteProvider(rawOrLocation, opts = {}) {
  const registered = listRemoteProviders();
  const location = typeof rawOrLocation === 'string'
    ? parseRemoteMountSpec(rawOrLocation, { ...opts, providers: registered })
    : rawOrLocation;

  if (!location || typeof location !== 'object' || !location.provider || !location.target) {
    throw new PlaygroundError('Invalid remote location object.', {
      code: 'invalid_remote_mount',
      exitCode: EXIT_CODES.VALIDATION,
    });
  }

  const provider = getRemoteProvider(location.provider);
  if (!provider) {
    throw new PlaygroundError(`No remote provider registered for "${location.provider}".`, {
      code: 'invalid_remote_mount',
      exitCode: EXIT_CODES.VALIDATION,
      suggestions: registered.length > 0
        ? [`Registered providers: ${registered.map((p) => p.name).sort().join(', ')}.`]
        : [],
    });
  }

  return { provider, location };
}
