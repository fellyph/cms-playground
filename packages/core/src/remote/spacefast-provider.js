// Built-in Spacefast remote state provider (spacefast://, sf://, https://<slug>.spacefast.app).

import { execFile as nodeExecFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { EXIT_CODES, PlaygroundError } from '../errors.js';
import {
  STATE_MANIFEST_FILENAME,
  copyStateFiles,
  resolveSafePath,
  sha256File,
  writeFileAtomic,
} from './state.js';

const execFileAsync = promisify(nodeExecFile);
const SPACEFAST_HOST_RE = /^([a-z0-9][a-z0-9-]*)\.spacefast\.app$/i;
const BRANCH_ROOT = '_cms-playground-branches';

function tryParseJson(text) {
  if (!text || typeof text !== 'string') {
    return null;
  }
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some CLIs print logs before a final JSON line; try the last brace-delimited block.
    const start = trimmed.lastIndexOf('\n{');
    if (start !== -1) {
      try {
        return JSON.parse(trimmed.slice(start + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function extractSfErrorDetails(error) {
  const stdout = typeof error?.stdout === 'string' ? error.stdout : '';
  const stderr = typeof error?.stderr === 'string' ? error.stderr : '';
  const parsed = tryParseJson(stderr) ?? tryParseJson(stdout);
  const errObj = parsed?.error && typeof parsed.error === 'object' ? parsed.error : parsed;
  const code = String(errObj?.code ?? '').toLowerCase();
  const status = Number(errObj?.status ?? errObj?.statusCode ?? error?.statusCode ?? 0);
  const message =
    errObj?.message ??
    (stderr.trim() || stdout.trim() || error?.message || 'Spacefast CLI command failed.');

  return { code, status, message, stdout, stderr, parsed };
}

function isNotFoundError(details) {
  const haystack = `${details.code} ${details.message}`.toLowerCase();
  return (
    details.status === 404 ||
    details.code === 'not_found' ||
    details.code === 'file_not_found' ||
    details.code === 'space_not_found' ||
    /\b404\b/.test(haystack) ||
    haystack.includes('not found') ||
    haystack.includes('no such file')
  );
}

function isAuthError(details) {
  const haystack = `${details.code} ${details.message}`.toLowerCase();
  return (
    details.status === 401 ||
    details.code === 'auth_required' ||
    details.code === 'unauthorized' ||
    details.code === 'unauthenticated' ||
    haystack.includes('auth_required') ||
    haystack.includes('no api key') ||
    haystack.includes('missing api key') ||
    haystack.includes('not authenticated') ||
    haystack.includes('login required') ||
    haystack.includes('unauthorized')
  );
}

/**
 * Appends common Spacefast CLI authentication and targeting flags.
 */
export function appendSfCommonFlags(args, options = {}, params = {}) {
  const team = options.team ?? params.team;
  const token = options.token ?? params.token;
  const apiUrl = options.apiUrl ?? params.apiUrl ?? params['api-url'];
  const profile = options.profile ?? params.profile;
  const claimToken = options.claimToken ?? params.claimToken ?? params['claim-token'];

  if (team) {
    args.push('--team', String(team));
  }
  if (token) {
    args.push('--token', String(token));
  }
  if (apiUrl) {
    args.push('--api-url', String(apiUrl));
  }
  if (profile) {
    args.push('--profile', String(profile));
  }
  if (claimToken) {
    args.push('--claim-token', String(claimToken));
  }
  return args;
}

/**
 * Executes a Spacefast CLI (`sf`) command with structured error classification.
 */
export async function runSfCommand(args, options = {}) {
  const sfBin = options.sfBin ?? 'sf';
  const execFn = options.execFile ?? execFileAsync;

  try {
    const result = await execFn(sfBin, args, {
      maxBuffer: 16 * 1024 * 1024,
      env: options.env ?? process.env,
    });
    const stdout = typeof result?.stdout === 'string' ? result.stdout : '';
    const stderr = typeof result?.stderr === 'string' ? result.stderr : '';
    return { stdout, stderr, json: tryParseJson(stdout) };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new PlaygroundError(
        `Spacefast CLI ("${sfBin}") was not found on PATH.`,
        {
          code: 'dependency_missing',
          exitCode: EXIT_CODES.NOT_FOUND,
          recovery: 'npm install -g @spacefast/cli',
          suggestions: [
            'Install the Spacefast CLI (`sf`) and ensure it is available on PATH.',
            'Authenticate with `sf login` or set SPACEFAST_API_KEY.',
          ],
        }
      );
    }

    const details = extractSfErrorDetails(error);

    if (isAuthError(details)) {
      throw new PlaygroundError(
        'Spacefast authentication required.',
        {
          code: 'auth_required',
          exitCode: EXIT_CODES.VALIDATION,
          recovery: 'sf login',
          suggestions: [
            'Run `sf login`, pass `--token`, or set `SPACEFAST_API_KEY`.',
          ],
        }
      );
    }

    if (isNotFoundError(details)) {
      const notFound = new PlaygroundError('Spacefast object not found.', {
        code: 'remote_not_found',
        exitCode: EXIT_CODES.NOT_FOUND,
      });
      notFound.isNotFound = true;
      throw notFound;
    }

    throw new PlaygroundError(`Spacefast ${args[0]} failed.`, {
      code: 'spacefast_error',
      exitCode: EXIT_CODES.NETWORK,
      retryable: true,
    });
  }
}

/**
 * Normalizes Spacefast publish JSON receipts across `{ data: ... }` and flat receipt shapes.
 */
export function parseSpacefastReceipt(rawJson) {
  const payload = rawJson?.data && typeof rawJson.data === 'object' ? rawJson.data : (rawJson ?? {});
  const spaceId = payload.space?.id ?? payload.spaceId ?? payload.space_id ?? null;
  const spaceSlug = payload.space?.slug ?? payload.spaceSlug ?? payload.space_slug ?? null;
  const versionId = payload.version?.id ?? payload.versionId ?? payload.version_id ?? null;
  const url =
    payload.urls?.live ??
    payload.urls?.url ??
    payload.url ??
    payload.liveUrl ??
    payload.live_url ??
    null;
  const versionUrl =
    payload.urls?.version ??
    payload.urls?.preview ??
    payload.versionUrl ??
    payload.version_url ??
    null;

  return {
    spaceId,
    spaceSlug,
    versionId,
    url,
    versionUrl,
    raw: rawJson ?? null,
  };
}

function assertMainPath(path) {
  if (path === BRANCH_ROOT || path.startsWith(`${BRANCH_ROOT}/`)) {
    throw new PlaygroundError(`Spacefast reserves "${BRANCH_ROOT}" for remote branches.`, {
      code: 'invalid_remote_mount',
      exitCode: EXIT_CODES.VALIDATION,
    });
  }
}

// sf records --git-branch on the version, but fetch only addresses a space and path.
function remoteObjectPath({ branch, prefix }, relPath = '') {
  if (branch === 'main') {
    assertMainPath(prefix || relPath);
    return [prefix, relPath].filter(Boolean).join('/');
  }
  // Keep slash-separated branch names in one unambiguous directory.
  return [BRANCH_ROOT, Buffer.from(branch).toString('hex'), prefix, relPath].filter(Boolean).join('/');
}

function checkManifestBranch(manifest, location) {
  if ((manifest?.branch ?? 'main') !== location.branch) {
    throw new PlaygroundError(`Spacefast manifest does not belong to branch "${location.branch}".`, {
      code: 'invalid_remote_manifest',
      exitCode: EXIT_CODES.VALIDATION,
    });
  }
}

export const spacefastProvider = {
  name: 'spacefast',
  label: 'Spacefast',
  schemes: ['spacefast', 'sf'],

  matchUrl(url) {
    if (url.protocol !== 'https:') {
      return null;
    }
    const match = SPACEFAST_HOST_RE.exec(url.hostname);
    if (!match) {
      return null;
    }
    const params = {};
    for (const [key, value] of url.searchParams.entries()) {
      params[key] = value;
    }
    return {
      target: match[1].toLowerCase(),
      prefix: decodeURIComponent(url.pathname),
      branch: url.hash ? decodeURIComponent(url.hash.slice(1)) : undefined,
      params,
    };
  },

  async readManifest({ location, options = {} }) {
    const remotePath = remoteObjectPath(location, STATE_MANIFEST_FILENAME);
    // sf fetch requires a file for the response body, even for a preview.
    const outFile = join(tmpdir(), `cms-pg-sf-manifest-${randomUUID()}.json`);
    writeFileSync(outFile, '', { flag: 'wx', mode: 0o600 });

    try {
      const args = [
        'fetch',
        remotePath,
        '--space',
        location.target,
        '--output',
        outFile,
        '--json',
      ];
      appendSfCommonFlags(args, options, location.params);

      await runSfCommand(args, options);

      let manifest;
      try {
        manifest = JSON.parse(readFileSync(outFile, 'utf8'));
      } catch {
        throw new PlaygroundError(`Corrupt remote state manifest in Spacefast space "${location.target}".`, {
          code: 'invalid_remote_manifest',
          exitCode: EXIT_CODES.VALIDATION,
        });
      }
      checkManifestBranch(manifest, location);
      return manifest;
    } catch (error) {
      if (error?.isNotFound || error?.code === 'remote_not_found') {
        return null;
      }
      throw error;
    } finally {
      rmSync(outFile, { force: true });
    }
  },

  async pull({ location, targetDir, manifest, paths, force = false, options = {}, log = () => {} }) {
    manifest ??= await this.readManifest({ location, options, log });
    if (!manifest) {
      return {
        status: 'empty',
        manifest: null,
        filesPulled: 0,
        filesSkipped: 0,
        bytes: 0,
      };
    }

    const absTargetDir = resolve(targetDir);
    const tmpDir = mkdtempSync(join(tmpdir(), 'cms-pg-sf-pull-'));
    let filesPulled = 0;
    let filesSkipped = 0;
    let bytes = 0;

    try {
      for (const relPath of paths ?? Object.keys(manifest.files ?? {})) {
        const entry = manifest.files[relPath];
        const dstPath = resolveSafePath(absTargetDir, relPath);

        if (!force && entry?.sha256 && sha256File(dstPath) === entry.sha256) {
          filesSkipped++;
          continue;
        }

        const tmpFile = join(tmpDir, `file-${filesPulled}.bin`);
        const remotePath = remoteObjectPath(location, relPath);
        const args = [
          'fetch',
          remotePath,
          '--space',
          location.target,
          '--output',
          tmpFile,
          '--json',
        ];
        appendSfCommonFlags(args, options, location.params);

        await runSfCommand(args, options);

        const content = readFileSync(tmpFile);
        writeFileAtomic(dstPath, content);
        filesPulled++;
        bytes += content.byteLength;
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    log(`Pulled ${filesPulled} file(s) (${filesSkipped} unchanged) from spacefast://${location.target}#${location.branch}`);

    return {
      status: 'pulled',
      manifest,
      filesPulled,
      filesSkipped,
      bytes,
    };
  },

  async push({ location, sourceDir, manifest, diff = null, message = null, options = {}, log = () => {} }) {
    checkManifestBranch(manifest, location);
    const prefix = remoteObjectPath(location);
    const stageDir = mkdtempSync(join(tmpdir(), 'cms-pg-sf-push-'));

    try {
      const stageRoot = prefix ? resolveSafePath(stageDir, prefix) : stageDir;
      const allRelPaths = Object.keys(manifest.files ?? {});
      if (!prefix) allRelPaths.forEach(assertMainPath);
      const { bytes } = copyStateFiles(sourceDir, stageRoot, allRelPaths);

      const manifestStagePath = join(stageRoot, STATE_MANIFEST_FILENAME);
      writeFileAtomic(manifestStagePath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

      const access = options.access ?? location.params?.access ?? 'private';
      const args = [
        'publish',
        stageDir,
        '--space',
        location.target,
        '--mode',
        'files',
        '--access',
        String(access),
        '--git-branch',
        location.branch,
        // A snapshot would remove every sibling branch from the live space.
        '--publish-mode',
        'additive',
        '--json',
        '-y',
      ];

      if (message) {
        args.push('--message', String(message));
      }
      appendSfCommonFlags(args, options, location.params);

      const { json } = await runSfCommand(args, options);
      const receipt = parseSpacefastReceipt(json);

      const filesPushed = diff
        ? diff.added.length + diff.modified.length
        : allRelPaths.length;
      const filesDeleted = diff ? diff.deleted.length : 0;

      log(
        `Pushed ${filesPushed} file(s) to spacefast://${location.target}#${location.branch}` +
          (receipt.versionId ? ` (version ${receipt.versionId})` : '')
      );

      return {
        status: 'pushed',
        manifest,
        filesPushed,
        filesDeleted,
        bytes,
        spaceId: receipt.spaceId,
        versionId: receipt.versionId,
        url: receipt.url,
        versionUrl: receipt.versionUrl,
      };
    } finally {
      rmSync(stageDir, { recursive: true, force: true });
    }
  },
};
