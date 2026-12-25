// Built-in file:// remote state provider for deterministic offline testing and local remote stores.

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { EXIT_CODES, PlaygroundError } from '../errors.js';
import { writeFileAtomic } from '../files.js';
import {
  STATE_MANIFEST_FILENAME,
  removeDeletedStateFiles,
  resolveSafePath,
  sha256File,
} from './state.js';

function resolveBranchRoot(location) {
  const branchesBase = resolve(location.target, '.branches');
  const branchRel = location.prefix ? `${location.branch}/${location.prefix}` : location.branch;
  return resolveSafePath(branchesBase, branchRel);
}

export const fileProvider = {
  name: 'file',
  label: 'Local File Remote',
  schemes: ['file'],

  async readManifest({ location }) {
    const branchRoot = resolveBranchRoot(location);
    const manifestPath = join(branchRoot, STATE_MANIFEST_FILENAME);
    if (!existsSync(manifestPath)) {
      return null;
    }

    try {
      return JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      throw new PlaygroundError(`Corrupt remote state manifest at "${manifestPath}".`, {
        code: 'invalid_remote_manifest',
        exitCode: EXIT_CODES.VALIDATION,
        cause: error,
      });
    }
  },

  async pull({ location, targetDir, manifest, paths, force = false, log = () => {} }) {
    manifest ??= await this.readManifest({ location });
    if (!manifest) {
      return {
        status: 'empty',
        manifest: null,
        filesPulled: 0,
        filesSkipped: 0,
        bytes: 0,
      };
    }

    const branchRoot = resolveBranchRoot(location);
    const absTargetDir = resolve(targetDir);
    mkdirSync(absTargetDir, { recursive: true });

    let filesPulled = 0;
    let filesSkipped = 0;
    let bytes = 0;

    for (const relPath of paths ?? Object.keys(manifest.files ?? {})) {
      const entry = manifest.files[relPath];
      const srcPath = resolveSafePath(branchRoot, relPath);
      const dstPath = resolveSafePath(absTargetDir, relPath);

      if (!force && entry?.sha256 && sha256File(dstPath) === entry.sha256) {
        filesSkipped++;
        continue;
      }

      if (!existsSync(srcPath)) {
        throw new PlaygroundError(`Remote state file "${relPath}" is missing from "${branchRoot}".`, {
          code: 'remote_file_missing',
          exitCode: EXIT_CODES.NOT_FOUND,
        });
      }

      const content = readFileSync(srcPath);
      writeFileAtomic(dstPath, content);
      filesPulled++;
      bytes += content.byteLength;
    }

    log(`Pulled ${filesPulled} file(s) (${filesSkipped} unchanged) from ${location.branch}`);

    return {
      status: 'pulled',
      manifest,
      filesPulled,
      filesSkipped,
      bytes,
    };
  },

  async push({ location, sourceDir, manifest, diff = null, log = () => {} }) {
    const branchRoot = resolveBranchRoot(location);
    const absSourceDir = resolve(sourceDir);
    mkdirSync(branchRoot, { recursive: true });

    let filesPushed = 0;
    let bytes = 0;

    for (const [relPath, entry] of Object.entries(manifest.files ?? {})) {
      const srcPath = resolveSafePath(absSourceDir, relPath);
      const dstPath = resolveSafePath(branchRoot, relPath);

      if (entry?.sha256 && sha256File(dstPath) === entry.sha256) {
        continue;
      }

      const content = readFileSync(srcPath);
      writeFileAtomic(dstPath, content);
      filesPushed++;
      bytes += content.byteLength;
    }

    const deletedPaths = Array.isArray(diff?.deleted) ? diff.deleted : [];
    const { filesDeleted } = removeDeletedStateFiles(branchRoot, deletedPaths);

    const manifestPath = join(branchRoot, STATE_MANIFEST_FILENAME);
    writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    log(`Pushed ${filesPushed} file(s), deleted ${filesDeleted} file(s) to branch "${location.branch}"`);

    return {
      status: 'pushed',
      manifest,
      filesPushed,
      filesDeleted,
      bytes,
    };
  },
};
