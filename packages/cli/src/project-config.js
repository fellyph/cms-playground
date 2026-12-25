// Project-level `.cms-playground.json` config discovery and validation.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { EXIT_CODES, PlaygroundError, formatJsonPointer } from '@cms-playground/core/errors';
import { parseMountSpec } from '@cms-playground/core/runtime';

export const PROJECT_CONFIG_FILENAME = '.cms-playground.json';

const ALLOWED_KEYS = new Set([
  'cms',
  'version',
  'php',
  'blueprint',
  'site',
  'port',
  'host',
  'autoMount',
  'mounts',
  'mountsBeforeInstall',
  'remoteMount',
  'remoteBranch',
  'publishTarget',
  'publishSpace',
  'publishTeam',
  'publishAccess',
]);

const STRING_FIELDS = [
  'cms',
  'version',
  'php',
  'blueprint',
  'site',
  'host',
  'remoteMount',
  'remoteBranch',
  'publishTarget',
  'publishSpace',
  'publishTeam',
  'publishAccess',
];

export const PUBLISH_ACCESS_LEVELS = Object.freeze(['private', 'team', 'public']);

/**
 * Walks up from `startDir` toward the filesystem root looking for `.cms-playground.json`.
 */
export function findProjectConfigPath(startDir = process.cwd()) {
  let current = resolve(startDir);

  while (true) {
    const candidate = join(current, PROJECT_CONFIG_FILENAME);
    if (existsSync(candidate)) {
      return candidate;
    }

    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/**
 * Validates parsed `.cms-playground.json` fields and returns normalized config entries.
 */
export function validateProjectConfig(raw, filePath = PROJECT_CONFIG_FILENAME) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PlaygroundError(`Invalid ${PROJECT_CONFIG_FILENAME} (${filePath}): expected a JSON object.`, {
      code: 'invalid_project_config',
      exitCode: EXIT_CODES.VALIDATION,
      pointer: '',
      suggestions: [`Replace ${PROJECT_CONFIG_FILENAME} with a JSON object such as { "cms": "joomla" }.`],
    });
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new PlaygroundError(
        `Invalid ${PROJECT_CONFIG_FILENAME} (${filePath}): unknown property "${key}".`,
        {
          code: 'invalid_project_config',
          exitCode: EXIT_CODES.VALIDATION,
          pointer: formatJsonPointer(key),
          suggestions: [`Allowed keys: ${Array.from(ALLOWED_KEYS).join(', ')}`],
        }
      );
    }
  }

  for (const field of STRING_FIELDS) {
    if (raw[field] === undefined) {
      continue;
    }
    if (typeof raw[field] !== 'string' || raw[field].trim().length === 0) {
      throw new PlaygroundError(
        `Invalid ${PROJECT_CONFIG_FILENAME} (${filePath}): "${field}" must be a non-empty string.`,
        {
          code: 'invalid_project_config',
          exitCode: EXIT_CODES.VALIDATION,
          pointer: formatJsonPointer(field),
        }
      );
    }
  }

  if (raw.publishAccess !== undefined && !PUBLISH_ACCESS_LEVELS.includes(raw.publishAccess)) {
    throw new PlaygroundError(
      `Invalid ${PROJECT_CONFIG_FILENAME} (${filePath}): "publishAccess" must be one of: ${PUBLISH_ACCESS_LEVELS.join(', ')}.`,
      {
        code: 'invalid_project_config',
        exitCode: EXIT_CODES.VALIDATION,
        pointer: formatJsonPointer('publishAccess'),
        suggestions: [`Use one of: ${PUBLISH_ACCESS_LEVELS.join(', ')}`],
      }
    );
  }

  if (raw.port !== undefined) {
    if (!Number.isInteger(raw.port) || raw.port < 0 || raw.port > 65535) {
      throw new PlaygroundError(
        `Invalid ${PROJECT_CONFIG_FILENAME} (${filePath}): "port" must be an integer between 0 and 65535.`,
        {
          code: 'invalid_project_config',
          exitCode: EXIT_CODES.VALIDATION,
          pointer: formatJsonPointer('port'),
        }
      );
    }
  }

  if (raw.autoMount !== undefined) {
    const validBool = typeof raw.autoMount === 'boolean';
    const validStr = typeof raw.autoMount === 'string' && raw.autoMount.trim().length > 0;
    if (!validBool && !validStr) {
      throw new PlaygroundError(
        `Invalid ${PROJECT_CONFIG_FILENAME} (${filePath}): "autoMount" must be a boolean or non-empty path string.`,
        {
          code: 'invalid_project_config',
          exitCode: EXIT_CODES.VALIDATION,
          pointer: formatJsonPointer('autoMount'),
        }
      );
    }
  }

  const configDir = dirname(resolve(filePath));
  const normalized = { ...raw };

  for (const listField of ['mounts', 'mountsBeforeInstall']) {
    if (raw[listField] === undefined) {
      continue;
    }
    if (!Array.isArray(raw[listField])) {
      throw new PlaygroundError(
        `Invalid ${PROJECT_CONFIG_FILENAME} (${filePath}): "${listField}" must be an array of "<host>:<vfs>" strings.`,
        {
          code: 'invalid_project_config',
          exitCode: EXIT_CODES.VALIDATION,
          pointer: formatJsonPointer(listField),
        }
      );
    }

    normalized[listField] = raw[listField].map((entry, index) => {
      if (typeof entry !== 'string' || !entry.trim()) {
        throw new PlaygroundError(
          `Invalid ${PROJECT_CONFIG_FILENAME} (${filePath}): "${listField}/${index}" must be a non-empty string.`,
          {
            code: 'invalid_project_config',
            exitCode: EXIT_CODES.VALIDATION,
            pointer: formatJsonPointer(listField, index),
          }
        );
      }
      try {
        return parseMountSpec(entry, configDir);
      } catch (err) {
        if (err instanceof PlaygroundError && err.pointer === undefined) {
          err.pointer = formatJsonPointer(listField, index);
        }
        throw err;
      }
    });
  }

  return normalized;
}

/**
 * Finds, reads, parses, and validates the nearest `.cms-playground.json` walking up from `startDir`.
 */
export function loadProjectConfig(startDir = process.cwd()) {
  const filePath = findProjectConfigPath(startDir);
  if (!filePath) {
    return null;
  }

  let stat;
  try {
    stat = statSync(filePath);
  } catch (err) {
    throw new PlaygroundError(`Cannot read ${PROJECT_CONFIG_FILENAME} at ${filePath}: ${err.message}`, {
      code: 'invalid_project_config',
      exitCode: EXIT_CODES.VALIDATION,
      cause: err,
    });
  }

  if (!stat.isFile()) {
    throw new PlaygroundError(`${PROJECT_CONFIG_FILENAME} at ${filePath} is not a file.`, {
      code: 'invalid_project_config',
      exitCode: EXIT_CODES.VALIDATION,
    });
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new PlaygroundError(
      `Invalid JSON in ${PROJECT_CONFIG_FILENAME} (${filePath}): ${err.message}`,
      {
        code: 'invalid_project_config',
        exitCode: EXIT_CODES.VALIDATION,
        pointer: '',
        cause: err,
      }
    );
  }

  const config = validateProjectConfig(parsed, filePath);
  return {
    path: filePath,
    dir: dirname(filePath),
    config,
  };
}
