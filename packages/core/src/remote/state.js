// CMS remote state scanning, manifest hashing, diffing, SQLite WAL checkpointing, and safe file ops.

import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, posix, relative, resolve, sep } from 'node:path';
import { EXIT_CODES, PlaygroundError } from '../errors.js';

export const STATE_MANIFEST_FILENAME = '.cms-playground-state.json';
export const REMOTE_META_FILENAME = '.cms-playground-remote.json';

export const DEFAULT_CMS_STATE_PATHS = Object.freeze({
  wp: Object.freeze(['wp-content/database', 'wp-content/uploads', 'wp-config.php']),
  joomla: Object.freeze(['data', 'images', 'configuration.php']),
  drupal: Object.freeze(['sites/default/files', 'sites/default/settings.php']),
  typo3: Object.freeze([
    'typo3conf/system/settings.php', 'typo3conf/sites', 'typo3conf/PackageStates.php', 'fileadmin',
    'config/system/settings.php', 'config/sites', 'public/fileadmin', 'var/sqlite',
  ]),
  kirby: Object.freeze(['content', 'site/accounts', 'site/config']),
});

const IGNORED_BASENAMES = new Set([
  '.cms-playground.lock',
  '.DS_Store',
  STATE_MANIFEST_FILENAME,
  REMOTE_META_FILENAME,
]);

const IGNORED_SUFFIXES = ['-shm', '-journal'];

function isTransientFile(fileName) {
  if (IGNORED_BASENAMES.has(fileName)) {
    return true;
  }
  return IGNORED_SUFFIXES.some((suffix) => fileName.endsWith(suffix));
}

function toPosixRelPath(relPath) {
  return relPath.split(sep).join(posix.sep);
}

/**
 * Resolves a relative path safely inside rootDir, throwing PlaygroundError on traversal escapes.
 */
export function resolveSafePath(rootDir, relPath) {
  const normalizedRoot = resolve(rootDir);
  const rel = String(relPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rel || rel.includes('\0')) {
    throw new PlaygroundError(`Unsafe relative state path "${relPath}".`, {
      code: 'unsafe_state_path',
      exitCode: EXIT_CODES.VALIDATION,
    });
  }

  const abs = resolve(normalizedRoot, rel);
  if (abs !== normalizedRoot && !abs.startsWith(normalizedRoot + sep)) {
    throw new PlaygroundError(`Unsafe state path "${relPath}" escapes root "${normalizedRoot}".`, {
      code: 'unsafe_state_path',
      exitCode: EXIT_CODES.VALIDATION,
    });
  }

  return abs;
}

/**
 * Atomically writes bytes or text to destPath using a sibling temp file + rename.
 */
export function writeFileAtomic(destPath, data, encoding) {
  mkdirSync(dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    if (encoding) {
      writeFileSync(tmpPath, data, encoding);
    } else {
      writeFileSync(tmpPath, data);
    }
    renameSync(tmpPath, destPath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw error;
  }
}

/**
 * Computes SHA-256 hex digest of a file on disk, or null if the file does not exist.
 */
export function sha256File(filePath) {
  if (!existsSync(filePath)) {
    return null;
  }
  const bytes = readFileSync(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Resolves the tracked state paths for a CMS adapter.
 * Uses site-specific paths if available, then `adapter.statePaths` if non-empty, else `DEFAULT_CMS_STATE_PATHS[adapter.name]`, else `[]` (whole site).
 */
export function resolveAdapterStatePaths(adapter, siteDir) {
  if (siteDir && adapter?.resolveStatePaths) {
    return adapter.resolveStatePaths(siteDir);
  }
  if (Array.isArray(adapter?.statePaths) && adapter.statePaths.length > 0) {
    return adapter.statePaths.map((p) => String(p).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')).filter(Boolean);
  }
  const name = typeof adapter === 'string' ? adapter : adapter?.name;
  if (name && Object.hasOwn(DEFAULT_CMS_STATE_PATHS, name)) {
    return [...DEFAULT_CMS_STATE_PATHS[name]];
  }
  return [];
}

function assertSymlinkWithinRoot(realRoot, candidatePath, relLabel) {
  let realTarget;
  try {
    realTarget = realpathSync(candidatePath);
  } catch (error) {
    throw new PlaygroundError(`Unresolvable symlink in state path "${relLabel}".`, {
      code: 'unsafe_state_path',
      exitCode: EXIT_CODES.VALIDATION,
      cause: error,
    });
  }

  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
    throw new PlaygroundError(`Symlink "${relLabel}" escapes state root "${realRoot}".`, {
      code: 'unsafe_state_path',
      exitCode: EXIT_CODES.VALIDATION,
    });
  }

  return realTarget;
}

/**
 * Walks tracked paths inside rootDir, skips transient lock/manifest files, rejects symlinks escaping rootDir,
 * and returns a sorted record mapping POSIX relative path -> `{ size, sha256 }`.
 */
export function scanStateDirectory(rootDir, statePaths = []) {
  const absRoot = resolve(rootDir);
  if (!existsSync(absRoot)) {
    return {};
  }

  const realRoot = realpathSync(absRoot);
  const visitedDirs = new Set();
  const entries = new Map();

  function recordFile(absFilePath, relPosix) {
    const name = basename(absFilePath);
    if (isTransientFile(name)) {
      return;
    }
    const bytes = readFileSync(absFilePath);
    entries.set(relPosix, {
      size: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  }

  function walkPath(absPath) {
    let lstat;
    try {
      lstat = lstatSync(absPath);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return;
      }
      throw error;
    }

    const relPosix = toPosixRelPath(relative(absRoot, absPath));
    const name = basename(absPath);

    if (relPosix && isTransientFile(name)) {
      return;
    }

    let effectivePath = absPath;
    let stat = lstat;

    if (lstat.isSymbolicLink()) {
      effectivePath = assertSymlinkWithinRoot(realRoot, absPath, relPosix || absPath);
      stat = lstatSync(effectivePath);
    }

    if (stat.isFile()) {
      if (relPosix) {
        recordFile(effectivePath, relPosix);
      }
      return;
    }

    if (stat.isDirectory()) {
      const realDir = realpathSync(effectivePath);
      if (visitedDirs.has(realDir)) {
        return;
      }
      visitedDirs.add(realDir);

      const children = readdirSync(effectivePath).sort();
      for (const child of children) {
        if (isTransientFile(child)) {
          continue;
        }
        walkPath(resolve(absPath, child));
      }
    }
  }

  const normalizedPaths = Array.isArray(statePaths) ? statePaths.filter(Boolean) : [];
  if (normalizedPaths.length === 0) {
    walkPath(absRoot);
  } else {
    for (const rel of normalizedPaths) {
      const target = resolveSafePath(absRoot, rel);
      walkPath(target);
    }
  }

  const sorted = {};
  for (const key of Array.from(entries.keys()).sort()) {
    sorted[key] = entries.get(key);
  }
  return sorted;
}

/**
 * Computes a deterministic SHA-256 revision hash over sorted `path:sha256` lines.
 */
export function computeStateRevision(filesRecord) {
  const files = filesRecord && typeof filesRecord === 'object' ? filesRecord : {};
  const lines = Object.keys(files)
    .sort()
    .map((relPath) => `${relPath}:${files[relPath].sha256}`);
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/**
 * Scans rootDir and builds a StateManifest object.
 */
export function buildStateManifest({
  rootDir,
  statePaths = [],
  cms = null,
  branch = 'main',
  parentRevision = null,
}) {
  const files = scanStateDirectory(rootDir, statePaths);
  const keys = Object.keys(files);
  let totalBytes = 0;
  for (const key of keys) {
    totalBytes += files[key].size;
  }

  return {
    schemaVersion: 1,
    revision: computeStateRevision(files),
    parentRevision: parentRevision ?? null,
    branch: branch ?? 'main',
    updatedAt: new Date().toISOString(),
    cms: typeof cms === 'string' ? { name: cms } : (cms ?? null),
    statePaths: [...statePaths],
    stats: {
      totalFiles: keys.length,
      totalBytes,
    },
    files,
  };
}

/**
 * Computes an incremental diff between two state manifests.
 */
export function computeStateDiff(baseManifest, nextManifest) {
  const baseFiles = baseManifest?.files ?? {};
  const nextFiles = nextManifest?.files ?? {};

  const added = [];
  const modified = [];
  const deleted = [];
  const unchanged = [];

  for (const relPath of Object.keys(nextFiles).sort()) {
    const prev = baseFiles[relPath];
    const next = nextFiles[relPath];
    if (!prev) {
      added.push(relPath);
    } else if (prev.sha256 !== next.sha256) {
      modified.push(relPath);
    } else {
      unchanged.push(relPath);
    }
  }

  for (const relPath of Object.keys(baseFiles).sort()) {
    if (!Object.hasOwn(nextFiles, relPath)) {
      deleted.push(relPath);
    }
  }

  return {
    added,
    modified,
    deleted,
    unchanged,
    hasChanges: added.length > 0 || modified.length > 0 || deleted.length > 0,
  };
}

/**
 * Best-effort SQLite WAL checkpoint (PRAGMA wal_checkpoint(TRUNCATE)) for all SQLite databases
 * inside the tracked statePaths of a running PHP-WASM instance. Never throws.
 */
export async function checkpointSqliteDatabases(php, documentRoot, statePaths = []) {
  if (!php || typeof php.run !== 'function') {
    return { checkpointed: [], skipped: true };
  }

  const root = String(documentRoot || '/var/www/html');
  const rootsJson = JSON.stringify(
    Array.isArray(statePaths) && statePaths.length > 0 ? statePaths : ['']
  );
  const docRootJson = JSON.stringify(root);

  const code = `<?php
$docRoot = rtrim((string) json_decode(${JSON.stringify(docRootJson)}, true), '/');
$relPaths = json_decode(${JSON.stringify(rootsJson)}, true);
if (!is_array($relPaths) || count($relPaths) === 0) {
  $relPaths = [''];
}
$hasPdo = class_exists('PDO') && in_array('sqlite', PDO::getAvailableDrivers(), true);
$hasSqlite3 = class_exists('SQLite3');
if (!$hasPdo && !$hasSqlite3) {
  echo json_encode(['checkpointed' => [], 'skipped' => true]);
  exit(0);
}
$targets = [];
foreach ($relPaths as $rel) {
  $path = $rel === '' ? $docRoot : $docRoot . '/' . ltrim((string) $rel, '/');
  if (is_file($path)) {
    $targets[] = $path;
  } elseif (is_dir($path)) {
    try {
      $iter = new RecursiveIteratorIterator(
        new RecursiveDirectoryIterator($path, FilesystemIterator::SKIP_DOTS)
      );
      foreach ($iter as $file) {
        if ($file->isFile()) {
          $targets[] = $file->getPathname();
        }
      }
    } catch (Throwable $e) {
      // Ignore unreadable directories.
    }
  }
}
$checkpointed = [];
foreach (array_unique($targets) as $filePath) {
  if (!preg_match('/\\.(sqlite3?|db)$/i', $filePath)) {
    continue;
  }
  $fh = @fopen($filePath, 'rb');
  if (!$fh) {
    continue;
  }
  $header = @fread($fh, 16);
  @fclose($fh);
  if ($header !== "SQLite format 3\\0") {
    continue;
  }
  try {
    if ($hasPdo) {
      $pdo = new PDO('sqlite:' . $filePath);
      $pdo->exec('PRAGMA wal_checkpoint(TRUNCATE)');
      $pdo = null;
    } else {
      $db = new SQLite3($filePath);
      $db->exec('PRAGMA wal_checkpoint(TRUNCATE)');
      $db->close();
    }
    $relOut = ltrim(substr($filePath, strlen($docRoot)), '/');
    $checkpointed[] = $relOut;
  } catch (Throwable $e) {
    // Best-effort only.
  }
}
echo json_encode(['checkpointed' => $checkpointed, 'skipped' => false]);
`;

  try {
    const response = await php.run({ code });
    const parsed = JSON.parse((response?.text || '').trim() || '{}');
    return {
      checkpointed: Array.isArray(parsed.checkpointed) ? parsed.checkpointed : [],
      skipped: Boolean(parsed.skipped),
    };
  } catch {
    return { checkpointed: [], skipped: true };
  }
}

/**
 * Safely copies relative POSIX paths from srcDir to dstDir using atomic writes.
 */
export function copyStateFiles(srcDir, dstDir, relPaths) {
  const absSrc = resolve(srcDir);
  const absDst = resolve(dstDir);
  let filesCopied = 0;
  let bytes = 0;

  for (const relPath of relPaths) {
    const srcPath = resolveSafePath(absSrc, relPath);
    const dstPath = resolveSafePath(absDst, relPath);
    if (!existsSync(srcPath)) {
      continue;
    }
    const content = readFileSync(srcPath);
    writeFileAtomic(dstPath, content);
    filesCopied++;
    bytes += content.byteLength;
  }

  return { filesCopied, bytes };
}

function pruneEmptyParents(dirPath, rootDir) {
  const normalizedRoot = resolve(rootDir);
  let current = dirPath;
  while (current !== normalizedRoot && current.startsWith(normalizedRoot + sep)) {
    try {
      if (readdirSync(current).length > 0) {
        break;
      }
      rmdirSync(current);
      current = dirname(current);
    } catch {
      break;
    }
  }
}

/**
 * Safely deletes relative POSIX paths from dstDir and prunes empty parent directories.
 */
export function removeDeletedStateFiles(dstDir, deletedRelPaths) {
  const absDst = resolve(dstDir);
  let filesDeleted = 0;

  for (const relPath of deletedRelPaths) {
    const target = resolveSafePath(absDst, relPath);
    if (existsSync(target)) {
      unlinkSync(target);
      filesDeleted++;
      pruneEmptyParents(dirname(target), absDst);
    }
  }

  return { filesDeleted };
}
