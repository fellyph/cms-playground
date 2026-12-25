// Stateful remote CMS state sync session (pull, push, conflict detection, and local sync metadata).

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EXIT_CODES, PlaygroundError } from '../errors.js';
import { writeFileAtomic } from '../files.js';
import { resolveRemoteProvider } from './registry.js';
import { formatRemoteLocation, parseRemoteMountSpec } from './spec.js';
import {
  REMOTE_META_FILENAME,
  buildStateManifest,
  checkpointSqliteDatabases,
  computeStateDiff,
  copyStateFiles,
  removeDeletedStateFiles,
  resolveAdapterStatePaths,
  resolveSafePath,
  sha256File,
} from './state.js';

function pullConflict(message) {
  return new PlaygroundError(message, {
    code: 'remote_conflict',
    exitCode: EXIT_CODES.CONFLICT,
    suggestions: ['Save your local edits before using --force to accept the remote version.'],
  });
}

function planPull(base, local, remote, force) {
  const merged = { ...local.files };
  const conflicts = [];
  const paths = new Set([...Object.keys(base?.files ?? {}), ...Object.keys(remote.files)]);
  for (const path of paths) {
    const original = base?.files?.[path]?.sha256;
    const here = local.files[path]?.sha256;
    const incoming = remote.files[path]?.sha256;
    if (here === incoming || (!force && incoming === original)) continue;
    if (!force && here !== original) {
      conflicts.push(path);
    } else if (incoming === undefined) {
      delete merged[path];
    } else {
      merged[path] = remote.files[path];
    }
  }
  if (conflicts.length) {
    throw pullConflict(`Conflicting changes to ${conflicts.join(', ')}.`);
  }
  return computeStateDiff(local, { files: merged });
}

function remoteKey(location) {
  return `${location.provider}://${location.target}/${location.prefix || ''}#${location.branch}`;
}

function readLocalSyncMeta(siteDir, location) {
  if (!siteDir) {
    return null;
  }
  const metaPath = join(resolve(siteDir), REMOTE_META_FILENAME);
  if (!existsSync(metaPath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8'));
    if (parsed?.remoteKey === remoteKey(location)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function writeLocalSyncMeta(siteDir, location, state) {
  if (!siteDir) {
    return;
  }
  const absSiteDir = resolve(siteDir);
  mkdirSync(absSiteDir, { recursive: true });
  const metaPath = join(absSiteDir, REMOTE_META_FILENAME);
  const payload = {
    schemaVersion: 1,
    remoteKey: remoteKey(location),
    remote: formatRemoteLocation(location),
    branch: location.branch,
    lastManifest: state.lastManifest ?? null,
    lastPulledAt: state.lastPulledAt ?? null,
    lastPushedAt: state.lastPushedAt ?? null,
  };
  writeFileAtomic(metaPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

/**
 * Creates a remote sync session for a CMS site directory.
 *
 * State machine: `status` is one of `'idle' | 'pulling' | 'pushing' | 'conflict' | 'error'`.
 *
 * @param {object} config
 * @param {string|object} config.remoteMount
 * @param {string} [config.branch]
 * @param {object|null} [config.adapter]
 * @param {string} config.siteDir
 * @param {object} [config.providerOptions]
 * @param {object|null} [config.php]
 * @param {string|null} [config.documentRoot]
 * @param {Function} [config.log]
 */
export function createRemoteSyncSession({
  remoteMount,
  branch = undefined,
  adapter = null,
  siteDir,
  providerOptions = {},
  php = null,
  documentRoot = null,
  log = () => {},
}) {
  if (!siteDir || typeof siteDir !== 'string') {
    throw new PlaygroundError('createRemoteSyncSession requires a non-empty siteDir path.', {
      code: 'invalid_remote_mount',
      exitCode: EXIT_CODES.VALIDATION,
    });
  }

  const resolvedSiteDir = resolve(siteDir);
  const { provider, location: parsedLocation } = resolveRemoteProvider(remoteMount, {
    defaultBranch: branch || 'main',
  });

  // If an explicit branch override was passed, validate it through parseRemoteMountSpec rules.
  const location = branch && branch !== parsedLocation.branch
    ? {
        ...parsedLocation,
        branch: parseRemoteMountSpec(`spacefast://validate#${branch}`).branch,
      }
    : parsedLocation;

  const publicLocation = Object.freeze({
    provider: provider.name,
    target: location.target,
    prefix: location.prefix,
    branch: location.branch,
    formatted: formatRemoteLocation(location),
  });
  const getStatePaths = () => state.runtimePaths ?? resolveAdapterStatePaths(adapter, resolvedSiteDir);
  const persisted = readLocalSyncMeta(resolvedSiteDir, location);

  const state = {
    status: 'idle',
    lastManifest: persisted?.lastManifest ?? null,
    lastPulledAt: persisted?.lastPulledAt ?? null,
    lastPushedAt: persisted?.lastPushedAt ?? null,
    lastError: null,
    php,
    documentRoot,
  };

  function assertIdle() {
    if (state.status === 'pulling' || state.status === 'pushing') {
      throw new PlaygroundError(`Remote sync operation already in progress (${state.status}).`, {
        code: 'remote_sync_busy',
        exitCode: EXIT_CODES.CONFLICT,
      });
    }
  }

  function setPhp(nextPhp, nextDocumentRoot = state.documentRoot, runtimePaths = null) {
    state.runtimePaths = runtimePaths;
    state.php = nextPhp ?? null;
    state.documentRoot = nextDocumentRoot ?? null;
  }

  function getDiff() {
    const currentManifest = buildStateManifest({
      rootDir: resolvedSiteDir,
      statePaths: getStatePaths(),
      cms: adapter?.name ?? null,
      branch: location.branch,
      parentRevision: state.lastManifest?.revision ?? null,
    });
    const diff = computeStateDiff(state.lastManifest, currentManifest);
    return {
      dirty: diff.hasChanges,
      diff,
      currentRevision: currentManifest.revision,
    };
  }

  function getStatus() {
    return {
      status: state.status,
      provider: provider.name,
      branch: location.branch,
      location: publicLocation,
      statePaths: [...getStatePaths()],
      lastRevision: state.lastManifest?.revision ?? null,
      lastPulledAt: state.lastPulledAt,
      lastPushedAt: state.lastPushedAt,
      lastError: state.lastError,
    };
  }

  async function pull({ force = false, dryRun = false, beforeApply } = {}) {
    assertIdle();
    state.status = 'pulling';
    state.lastError = null;

    try {
      const manifest = await provider.readManifest({ location, options: providerOptions, log });
      if (!manifest) {
        if (!dryRun) await beforeApply?.(null);
        state.status = 'idle';
        return { status: 'empty', manifest: null, filesPulled: 0, filesSkipped: 0, bytes: 0, dryRun };
      }
      if (!manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
        throw new PlaygroundError('Remote manifest is missing its file list.', {
          code: 'invalid_remote_manifest', exitCode: EXIT_CODES.VALIDATION,
        });
      }

      const statePaths = getStatePaths();
      const local = buildStateManifest({ rootDir: resolvedSiteDir, statePaths });
      const diff = planPull(state.lastManifest, local, manifest, force);
      const downloads = [...diff.added, ...diff.modified];
      const result = {
        manifest,
        diff,
        filesPulled: downloads.length,
        filesDeleted: diff.deleted.length,
        filesSkipped: Object.keys(manifest.files).length - downloads.length,
        bytes: 0,
      };
      if (dryRun) {
        state.status = 'idle';
        return { ...result, status: 'dry-run', dryRun: true };
      }

      // Stage downloads so a partial fetch or a changing remote cannot overwrite local edits.
      const stage = downloads.length ? mkdtempSync(join(tmpdir(), 'cms-pg-pull-')) : null;
      try {
        if (stage) {
          await provider.pull({
            location,
            targetDir: stage,
            manifest,
            paths: downloads,
            statePaths,
            force,
            options: providerOptions,
            log,
          });
          for (const path of downloads) {
            if (sha256File(resolveSafePath(stage, path)) !== manifest.files[path].sha256) {
              throw pullConflict(`Remote file changed during pull: ${path}`);
            }
          }
        }
        // Downloads may take time. Recheck all affected files before the first write.
        if (!force) {
          for (const path of [...downloads, ...diff.deleted]) {
            const current = sha256File(resolveSafePath(resolvedSiteDir, path));
            if (current !== (local.files[path]?.sha256 ?? null)) {
              throw pullConflict(`Local file changed during pull: ${path}`);
            }
          }
        }
        await beforeApply?.(manifest);
        if (stage) result.bytes = copyStateFiles(stage, resolvedSiteDir, downloads).bytes;
        removeDeletedStateFiles(resolvedSiteDir, diff.deleted);
      } finally {
        if (stage) rmSync(stage, { recursive: true, force: true });
      }
      state.lastManifest = manifest;
      state.lastPulledAt = new Date().toISOString();
      writeLocalSyncMeta(resolvedSiteDir, location, state);
      state.status = 'idle';
      return { ...result, status: 'pulled' };
    } catch (error) {
      state.status = error?.code === 'remote_conflict' ? 'conflict' : 'error';
      state.lastError = error?.message ?? String(error);
      throw error;
    }
  }

  async function push({ force = false, dryRun = false, message = null } = {}) {
    assertIdle();
    state.status = 'pushing';
    state.lastError = null;

    try {
      const statePaths = getStatePaths();
      if (!dryRun && state.php) {
        await checkpointSqliteDatabases(state.php, state.documentRoot, statePaths);
      }

      const remoteManifest = await provider.readManifest({
        location,
        options: providerOptions,
        log,
      });

      const knownRevision = state.lastManifest?.revision ?? null;
      if (remoteManifest?.revision && remoteManifest.revision !== knownRevision && !force) {
        state.status = 'conflict';
        const err = new PlaygroundError(
          `Remote branch "${location.branch}" has revision ${remoteManifest.revision.slice(0, 12)}, ` +
            `which differs from local base revision ${knownRevision ? knownRevision.slice(0, 12) : '(none)'}.`,
          {
            code: 'remote_conflict',
            exitCode: EXIT_CODES.CONFLICT,
            suggestions: [
              'Pull the latest remote state first, or re-run with --force to overwrite the remote branch.',
            ],
          }
        );
        state.lastError = err.message;
        throw err;
      }

      const nextManifest = buildStateManifest({
        rootDir: resolvedSiteDir,
        statePaths,
        cms: adapter?.name ?? null,
        branch: location.branch,
        parentRevision: remoteManifest?.revision ?? knownRevision,
      });

      const diff = computeStateDiff(remoteManifest ?? state.lastManifest, nextManifest);
      if (dryRun) {
        state.status = 'idle';
        return {
          status: 'dry-run',
          dryRun: true,
          manifest: !diff.hasChanges && remoteManifest ? remoteManifest : nextManifest,
          diff,
          filesPushed: diff.added.length + diff.modified.length,
          filesDeleted: diff.deleted.length,
          bytes: 0,
        };
      }

      if (!diff.hasChanges && remoteManifest) {
        state.lastManifest = remoteManifest;
        writeLocalSyncMeta(resolvedSiteDir, location, state);
        state.status = 'idle';
        return {
          status: 'unchanged',
          manifest: remoteManifest,
          diff,
          filesPushed: 0,
          filesDeleted: 0,
          bytes: 0,
        };
      }

      const result = await provider.push({
        location,
        sourceDir: resolvedSiteDir,
        manifest: nextManifest,
        diff,
        statePaths,
        message,
        force: Boolean(force),
        options: providerOptions,
        log,
      });

      state.lastManifest = result?.manifest ?? nextManifest;
      state.lastPushedAt = new Date().toISOString();
      writeLocalSyncMeta(resolvedSiteDir, location, state);
      state.status = 'idle';

      return {
        ...result,
        diff,
      };
    } catch (error) {
      if (state.status !== 'conflict') {
        state.status = 'error';
      }
      state.lastError = error?.message ?? String(error);
      throw error;
    }
  }

  async function sync({ direction = 'push', force = false, dryRun = false, message = null } = {}) {
    if (direction === 'pull') {
      return pull({ force, dryRun });
    }
    if (direction === 'push') {
      return push({ force, dryRun, message });
    }
    if (direction === 'both') {
      const pullResult = await pull({ force, dryRun });
      const pushResult = await push({ force, dryRun, message });
      return { pull: pullResult, push: pushResult };
    }

    throw new PlaygroundError(`Invalid sync direction "${direction}". Expected "pull", "push", or "both".`, {
      code: 'invalid_sync_direction',
      exitCode: EXIT_CODES.VALIDATION,
    });
  }

  return {
    location: publicLocation,
    provider,
    get statePaths() { return [...getStatePaths()]; },
    setPhp,
    getDiff,
    getStatus,
    pull,
    push,
    sync,
  };
}
