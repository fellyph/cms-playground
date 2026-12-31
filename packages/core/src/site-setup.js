import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getCacheDir } from './cache.js';
import { DOCUMENT_ROOT, mountDirectories, moveDirectoryContents, unpackZip } from './runtime.js';

export async function installSiteFiles({ php, adapter, version, log }, { bundle, restorePaths } = {}) {
  bundle ??= await adapter.resolveBundle({ version, cacheDir: getCacheDir(adapter.name), log });
  if (!bundle?.zipBytes) return bundle;

  log(`Unpacking ${adapter.label} ${bundle.version ?? version}...`);
  if (!restorePaths) {
    await unpackZip(php, bundle.zipBytes, bundle.extractTo ?? DOCUMENT_ROOT);
    return bundle;
  }

  // Restores skip the installer. Keep local files and avoid re-seeding deleted sample content.
  const extractTo = '/tmp/remote-bundle';
  await unpackZip(php, bundle.zipBytes, extractTo);
  await moveDirectoryContents(php, extractTo, DOCUMENT_ROOT, {
    unwrapSingleDir: true,
    skipExisting: true,
    exclude: restorePaths,
  });
  return bundle;
}

export async function restoreRemoteSite(setup, session, workDir) {
  // The public front controller can be part of the synced application state.
  // Its CLI entrypoint is installed with the bundle, outside the web root.
  const { adapter } = setup;
  const hasCore = adapter.publicDir && adapter.cliEntrypoint
    ? existsSync(join(workDir, adapter.cliEntrypoint))
    : existsSync(join(workDir, 'index.php')) || existsSync(join(workDir, 'public', 'index.php'));
  let bundle = null;
  let hasState = false;
  setup.log(`Pulling remote state from ${session.location.formatted}...`);
  await session.pull({
    // Install only after the pull has checked for conflicts and verified the downloaded files.
    async beforeApply(manifest) {
      hasState = Object.keys(manifest?.files ?? {}).length > 0;
      if (!hasCore) {
        bundle = await installSiteFiles(setup, { restorePaths: hasState ? session.statePaths : null });
      }
    },
  });
  return { bundle, site: hasCore || hasState ? workDir : null };
}

export async function configureSite(
  { php, adapter, log, debugLog, mountsBeforeInstall },
  { url, password, site = null, bundle, remote = false }
) {
  php.chdir(DOCUMENT_ROOT);
  if (mountsBeforeInstall.length > 0) {
    debugLog(`Mounting ${mountsBeforeInstall.length} pre-install director${mountsBeforeInstall.length === 1 ? 'y' : 'ies'}...`);
    await mountDirectories(php, mountsBeforeInstall);
  }

  log(`Configuring ${adapter.label}...`);
  return (await adapter.configure({
    php, documentRoot: DOCUMENT_ROOT, url, password, site, bundle, log,
    ...(remote && { remote }),
  })) ?? {};
}
