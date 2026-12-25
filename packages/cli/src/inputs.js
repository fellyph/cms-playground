// Turns paths and URLs from CLI flags, config files and MCP arguments into core options.

import { resolve } from 'node:path';

export function resolveMaybeUrl(value, baseDir) {
  if (!value) {
    return null;
  }
  return /^https?:\/\//i.test(value) ? value : resolve(baseDir, value);
}

/**
 * `autoMount` is `true` for `baseDir` itself, or a path relative to it.
 */
export function resolveAutoMount(autoMount, baseDir) {
  if (!autoMount) {
    return null;
  }
  return autoMount === true ? baseDir : resolve(baseDir, autoMount);
}
