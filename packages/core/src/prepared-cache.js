// Persistent prepared-site cache for instant ephemeral CMS boots via Copy-on-Write OverlayFS.

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { removeDirForce } from './overlay-fs.js';

export const PREPARED_CACHE_SCHEMA_VERSION = 5;
export const PREPARED_META_FILE = '.cms-playground-prepared.json';
export const PREPARED_HOT_PACK_FILE = '.cms-playground-hot.pack';

const HOT_PACK_MAGIC = Buffer.from('CPHP', 'ascii');
const MAX_HOT_PACK_BYTES = 48 * 1024 * 1024;

function sanitizeSegment(value) {
  return String(value ?? 'default').replace(/[^a-zA-Z0-9._-]+/g, '_');
}

/**
 * Computes a fast stat-based fingerprint for one or more cached bundle files on disk.
 * Returns null if any required file is missing.
 */
export function fingerprintFiles(paths) {
  const parts = [];
  for (const filePath of paths) {
    if (!existsSync(filePath)) {
      return null;
    }
    try {
      const st = statSync(filePath);
      if (!st.isFile() || st.size === 0) {
        return null;
      }
      parts.push(`${st.size}:${Math.trunc(st.mtimeMs)}`);
    } catch {
      return null;
    }
  }
  return parts.join('|');
}

export function getPreparedSiteDir(cacheDir, version, phpVersion) {
  const key = `v${PREPARED_CACHE_SCHEMA_VERSION}-${sanitizeSegment(version)}-php${sanitizeSegment(phpVersion)}`;
  return join(cacheDir, 'prepared', key);
}

/**
 * Returns `{ preparedDir, meta }` if a valid, matching prepared site exists on disk, else `null`.
 */
export function findPreparedSite({ cacheDir, cms, version, phpVersion, fingerprint }) {
  if (!cacheDir || !cms || !version || !phpVersion || !fingerprint) {
    return null;
  }

  const preparedDir = getPreparedSiteDir(cacheDir, version, phpVersion);
  const metaPath = join(preparedDir, PREPARED_META_FILE);

  if (!existsSync(metaPath)) {
    return null;
  }

  try {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    if (
      meta &&
      meta.schemaVersion === PREPARED_CACHE_SCHEMA_VERSION &&
      meta.cms === cms &&
      meta.version === version &&
      meta.phpVersion === String(phpVersion) &&
      meta.fingerprint === fingerprint
    ) {
      return { preparedDir, meta };
    }
  } catch {
    // Corrupt metadata; treat as cache miss.
  }

  return null;
}

/**
 * Creates a unique staging directory next to the target prepared site directory.
 */
export function createPreparedStagingDir(cacheDir) {
  const parent = join(cacheDir, 'prepared');
  mkdirSync(parent, { recursive: true });
  const stagingDir = join(parent, `.building-${process.pid}-${randomBytes(4).toString('hex')}`);
  mkdirSync(stagingDir, { recursive: true });
  return stagingDir;
}

function makeTreeUserWritable(dir) {
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isDirectory()) {
        if ((stat.mode & 0o700) !== 0o700) {
          chmodSync(current, (stat.mode & 0o777) | 0o700);
        }
        for (const name of readdirSync(current)) {
          stack.push(join(current, name));
        }
      } else if ((stat.mode & 0o600) !== 0o600) {
        chmodSync(current, (stat.mode & 0o777) | 0o600);
      }
    } catch {
      // Best-effort permission normalization.
    }
  }
}

/**
 * Atomically publishes a staged prepared site into its canonical cache path.
 */
export function commitPreparedSite({
  stagingDir,
  cacheDir,
  cms,
  version,
  phpVersion,
  fingerprint,
  bundleMeta = {},
  preparedUrl = 'http://127.0.0.1:8790',
  credentials = null,
}) {
  const preparedDir = getPreparedSiteDir(cacheDir, version, phpVersion);
  makeTreeUserWritable(stagingDir);

  const meta = {
    schemaVersion: PREPARED_CACHE_SCHEMA_VERSION,
    cms,
    version,
    phpVersion: String(phpVersion),
    fingerprint,
    bundleMeta,
    preparedUrl,
    credentials,
    preparedAt: new Date().toISOString(),
  };

  writeFileSync(join(stagingDir, PREPARED_META_FILE), `${JSON.stringify(meta, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });

  if (existsSync(preparedDir)) {
    // If a concurrent process already committed a valid identical entry, discard our staging dir.
    const existing = findPreparedSite({ cacheDir, cms, version, phpVersion, fingerprint });
    if (existing) {
      removeDirForce(stagingDir);
      return existing;
    }
    removeDirForce(preparedDir);
  }

  try {
    renameSync(stagingDir, preparedDir);
    return { preparedDir, meta };
  } catch {
    // Another process may have raced us on renameSync.
    const existing = findPreparedSite({ cacheDir, cms, version, phpVersion, fingerprint });
    removeDirForce(stagingDir);
    if (existing) {
      return existing;
    }
    throw new Error(`Failed to commit prepared site cache to ${preparedDir}`);
  }
}

/**
 * Writes recorded hot lower-layer files, directory stats, dir listings, and ENOENT misses
 * into a single uncompressed binary pack for zero-syscall preloading on future runs.
 */
export function writeHotPack(preparedDir, recorder) {
  if (!preparedDir || !recorder) {
    return;
  }
  const filesMeta = [];
  const chunks = [];
  let offset = 0;

  for (const [rel, entry] of recorder.files.entries()) {
    if (!entry?.buf || offset + entry.buf.length > MAX_HOT_PACK_BYTES) {
      continue;
    }
    filesMeta.push([rel, entry.mode, entry.size, entry.mtimeMs, offset]);
    chunks.push(entry.buf);
    offset += entry.buf.length;
  }

  const dirsMeta = [];
  for (const [rel, entry] of recorder.dirs.entries()) {
    dirsMeta.push([rel, entry.mode, entry.mtimeMs]);
  }

  const dirEntries = [];
  for (const [rel, entries] of recorder.dirEntries.entries()) {
    dirEntries.push([rel, entries]);
  }

  const headerBuf = Buffer.from(
    JSON.stringify({
      dirs: dirsMeta,
      files: filesMeta,
      misses: Array.from(recorder.misses),
      dirEntries,
    }),
    'utf8'
  );

  const prefix = Buffer.allocUnsafe(8);
  HOT_PACK_MAGIC.copy(prefix, 0);
  prefix.writeUInt32LE(headerBuf.length, 4);

  const fullBuf = Buffer.concat([prefix, headerBuf, ...chunks]);
  const target = join(preparedDir, PREPARED_HOT_PACK_FILE);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, fullBuf);
    renameSync(tmp, target);
  } catch {
    try {
      removeDirForce(tmp);
    } catch {}
  }
}

/**
 * Asynchronously reads and parses `.cms-playground-hot.pack` if present.
 * Runs concurrently with `bootPhp()` so its ~2ms SSD read is hidden behind WASM startup.
 */
export async function loadHotPackAsync(preparedDir) {
  if (!preparedDir) {
    return null;
  }
  const packPath = join(preparedDir, PREPARED_HOT_PACK_FILE);
  try {
    const raw = await readFile(packPath);
    if (raw.length < 8 || !raw.subarray(0, 4).equals(HOT_PACK_MAGIC)) {
      return null;
    }
    const headerLen = raw.readUInt32LE(4);
    if (8 + headerLen > raw.length) {
      return null;
    }
    const header = JSON.parse(raw.subarray(8, 8 + headerLen).toString('utf8'));
    const data = raw.subarray(8 + headerLen);
    return {
      dirs: header.dirs ?? [],
      files: header.files ?? [],
      misses: header.misses ?? [],
      dirEntries: header.dirEntries ?? [],
      data,
    };
  } catch {
    return null;
  }
}

