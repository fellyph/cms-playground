// Built-in Spacefast static website publisher via `sf publish --mode website`.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  appendSfCommonFlags,
  parseSpacefastReceipt,
  runSfCommand,
} from '../remote/spacefast-provider.js';
import { writeFileAtomic } from '../files.js';
import { resolveSafePath } from '../remote/state.js';
import { MANIFEST_FILENAME } from './manifest.js';
import { registerPublisher } from './publisher.js';

/**
 * Built-in Spacefast publisher for static site exports.
 * Stages exported files and `.cms-playground-manifest.json`, then invokes `sf publish --mode website --json -y`.
 */
export const spacefastPublisher = {
  name: 'spacefast',
  label: 'Spacefast',

  async publish({ files, manifest, options = {}, log = () => {} }) {
    const keepOutput = Boolean(options.keepOutput && options.outputDir);
    const writeManifest = options.writeManifest !== false;
    const stageDir = keepOutput
      ? resolve(options.outputDir)
      : mkdtempSync(join(tmpdir(), 'cms-pg-sf-static-'));

    try {
      mkdirSync(stageDir, { recursive: true });

      let filesWritten = 0;
      let totalBytes = 0;

      for (const [relPath, entry] of files.entries()) {
        const dest = resolveSafePath(stageDir, relPath);
        const bytes = entry.body instanceof Uint8Array ? entry.body : new Uint8Array(entry.body);
        writeFileAtomic(dest, bytes);
        filesWritten++;
        totalBytes += bytes.byteLength;
      }

      if (writeManifest && manifest) {
        const manifestPath = join(stageDir, MANIFEST_FILENAME);
        writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      }

      const args = ['publish', stageDir, '--mode', 'website', '--json', '-y'];

      if (options.space) {
        args.push('--space', String(options.space));
      }
      if (options.access) {
        args.push('--access', String(options.access));
      }
      const gitBranch = options.gitBranch ?? options.branch;
      if (gitBranch) {
        args.push('--git-branch', String(gitBranch));
      }
      if (options.message) {
        args.push('--message', String(options.message));
      }
      if (options.dryRun) {
        args.push('--dry-run');
      }
      appendSfCommonFlags(args, options);

      const { json } = await runSfCommand(args, options);
      const receipt = parseSpacefastReceipt(json);

      log(
        `Published ${filesWritten} static file(s) (${totalBytes} bytes) to Spacefast` +
          (receipt.url ? `: ${receipt.url}` : '')
      );

      return {
        target: 'spacefast',
        spaceId: receipt.spaceId,
        spaceSlug: receipt.spaceSlug,
        versionId: receipt.versionId,
        url: receipt.url,
        versionUrl: receipt.versionUrl,
        dryRun: Boolean(options.dryRun),
        outputDir: keepOutput ? stageDir : null,
        filesWritten,
        bytes: totalBytes,
        manifest,
        receipt: receipt.raw,
      };
    } finally {
      if (!keepOutput) {
        rmSync(stageDir, { recursive: true, force: true });
      }
    }
  },
};

registerPublisher(spacefastPublisher);
