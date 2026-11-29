// Pluggable static publisher registry and built-in local directory publisher.

import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { MANIFEST_FILENAME, computeManifestDiff } from './manifest.js';

function writeFileAtomic(destPath, data, encoding) {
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

const publishers = new Map();

/**
 * Registers a static publish target (e.g. 'local', future 'spacefast', 'cloudflare-pages', 'cloudflare-r2').
 *
 * @param {object} publisher
 * @param {string} publisher.name    Canonical target name
 * @param {string} publisher.label   Human-readable target name
 * @param {Function} publisher.publish
 */
export function registerPublisher(publisher) {
  if (!publisher?.name || typeof publisher.publish !== 'function') {
    throw new Error(`Invalid publisher: ${publisher?.name ?? '(unnamed)'}`);
  }

  publishers.set(String(publisher.name).toLowerCase(), publisher);
  return publisher;
}

/**
 * Looks up a registered publisher by name.
 */
export function getPublisher(name) {
  return publishers.get(String(name).toLowerCase()) ?? null;
}

/**
 * Returns all registered publishers.
 */
export function listPublishers() {
  return Array.from(publishers.values());
}

/**
 * Safely resolves a relative POSIX path inside rootDir, rejecting traversal escapes.
 */
function resolveInside(rootDir, relPath) {
  const abs = resolve(rootDir, relPath);
  if (abs !== rootDir && !abs.startsWith(rootDir + sep)) {
    throw new Error(`Unsafe output path "${relPath}" escapes target directory "${rootDir}"`);
  }
  return abs;
}

/**
 * Removes empty parent directories up to (but not including) rootDir.
 */
function pruneEmptyParents(dirPath, rootDir) {
  let current = dirPath;
  while (current !== rootDir && current.startsWith(rootDir + sep)) {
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
 * Built-in local directory publisher.
 * Writes static files and a content-addressed manifest; supports safe --clean pruning via manifest diff.
 */
export const localPublisher = {
  name: 'local',
  label: 'Local Directory',

  async publish({ files, manifest, options = {}, log = () => {} }) {
    const outputDir = resolve(options.outputDir ?? './dist');
    const clean = Boolean(options.clean);
    const writeManifest = options.writeManifest !== false;

    mkdirSync(outputDir, { recursive: true });

    const manifestPath = join(outputDir, MANIFEST_FILENAME);
    let previousManifest = null;

    if (existsSync(manifestPath)) {
      try {
        previousManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      } catch {
        previousManifest = null;
      }
    }

    const diff = computeManifestDiff(previousManifest, manifest);
    let filesWritten = 0;
    let totalBytes = 0;

    for (const [relPath, entry] of files.entries()) {
      const dest = resolveInside(outputDir, relPath);
      mkdirSync(dirname(dest), { recursive: true });
      const bytes = entry.body instanceof Uint8Array ? entry.body : new Uint8Array(entry.body);
      writeFileAtomic(dest, bytes);
      filesWritten++;
      totalBytes += bytes.byteLength;
    }

    let filesDeleted = 0;
    if (clean && diff.deleted.length > 0) {
      for (const relPath of diff.deleted) {
        const target = resolveInside(outputDir, relPath);
        if (existsSync(target)) {
          unlinkSync(target);
          filesDeleted++;
          pruneEmptyParents(dirname(target), outputDir);
        }
      }
    }

    if (writeManifest) {
      writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    }

    log(`Published ${filesWritten} file(s) (${totalBytes} bytes) to ${outputDir}`);

    return {
      target: 'local',
      outputDir,
      filesWritten,
      filesDeleted,
      bytes: totalBytes,
      diff,
      manifest,
    };
  },
};

registerPublisher(localPublisher);
