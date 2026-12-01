// Content-addressed publish manifest and incremental diff helpers for static exports.

import { createHash } from 'node:crypto';

export const MANIFEST_FILENAME = '.cms-playground-manifest.json';

/**
 * Computes the SHA-256 hex digest of a Uint8Array or Buffer.
 */
export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Builds a deterministic, content-addressed PublishManifest from exported files.
 *
 * @param {object} params
 * @param {Map<string, { body: Uint8Array, contentType: string, sourcePath: string, isHtml?: boolean }>} params.files
 * @param {{ name: string, version?: string|null, phpVersion?: string|null }} params.cms
 * @param {'relative'|'base-url'} params.urlMode
 * @param {string|null} [params.baseUrl]
 * @param {{ pages?: number, assets?: number, durationMs?: number, errors?: Array<object> }} [params.stats]
 */
export function buildManifest({ files, cms, urlMode = 'relative', baseUrl = null, stats = {} }) {
  const sortedPaths = Array.from(files.keys()).sort();
  const fileEntries = {};
  let totalBytes = 0;
  let pages = 0;
  let assets = 0;

  for (const relPath of sortedPaths) {
    const entry = files.get(relPath);
    const bytes = entry.body instanceof Uint8Array ? entry.body : new Uint8Array(entry.body);
    totalBytes += bytes.byteLength;

    if (entry.isHtml) {
      pages++;
    } else {
      assets++;
    }

    fileEntries[relPath] = {
      size: bytes.byteLength,
      sha256: sha256Hex(bytes),
      contentType: entry.contentType ?? 'application/octet-stream',
      sourcePath: entry.sourcePath ?? `/${relPath}`,
    };
  }

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    cms: {
      name: cms?.name ?? 'unknown',
      version: cms?.version ?? null,
      phpVersion: cms?.phpVersion ?? null,
    },
    urlMode,
    baseUrl: baseUrl ?? null,
    stats: {
      pages: stats.pages ?? pages,
      assets: stats.assets ?? assets,
      totalFiles: sortedPaths.length,
      totalBytes,
      durationMs: stats.durationMs ?? 0,
      redirects: stats.redirects ?? 0,
      warnings: stats.warnings ?? [],
      errors: stats.errors ?? [],
    },
    files: fileEntries,
  };
}

/**
 * Computes an incremental diff between two PublishManifests (useful for edge/CDN publishers).
 */
export function computeManifestDiff(previousManifest, nextManifest) {
  const prevFiles = previousManifest?.files ?? {};
  const nextFiles = nextManifest?.files ?? {};

  const added = [];
  const modified = [];
  const deleted = [];
  const unchanged = [];

  for (const relPath of Object.keys(nextFiles).sort()) {
    const prev = prevFiles[relPath];
    const next = nextFiles[relPath];

    if (!prev) {
      added.push(relPath);
    } else if (prev.sha256 !== next.sha256) {
      modified.push(relPath);
    } else {
      unchanged.push(relPath);
    }
  }

  for (const relPath of Object.keys(prevFiles).sort()) {
    if (!Object.hasOwn(nextFiles, relPath)) {
      deleted.push(relPath);
    }
  }

  return { added, modified, deleted, unchanged };
}
