// Core HTTP server, headless Blueprint runner, snapshot builder, and CMS CLI runner backed by @php-wasm/node.

import http from 'node:http';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { loadBlueprint, runBlueprint, validateBlueprintSteps } from './blueprints.js';
import { getCacheDir } from './cache.js';
import { EXIT_CODES, PlaygroundError, classifyError } from './errors.js';
import { createOverlayFsMountHandler, removeDirForce } from './overlay-fs.js';
import {
  commitPreparedSite,
  createPreparedStagingDir,
  findPreparedSite,
  loadHotPackAsync,
  writeHotPack,
} from './prepared-cache.js';
import {
  DOCUMENT_ROOT,
  bootPhp,
  createRequestQueue,
  loadPhpWasm,
  mountDirectories,
  moveDirectoryContents,
  packZip,
  randomPassword,
  runPhpCode,
  unpackZip,
} from './runtime.js';
import { createRemoteSyncSession } from './remote/index.js';
import { createWorkerPool, resolveWorkerCount } from './worker-pool.js';

let staticModulePromise = null;
function loadStaticModule() {
  if (!staticModulePromise) {
    staticModulePromise = import('./static/index.js');
  }
  return staticModulePromise;
}

const SITE_LOCK_FILE = '.cms-playground.lock';
const SITE_MARKER_FILE = '.cms-playground-site.json';
const RECOGNIZED_SITE_MARKERS = [
  SITE_MARKER_FILE,
  'configuration.php',
  'wp-config.php',
  'wp-load.php',
  'sites/default/settings.php',
  'kirby',
  'public/typo3',
  'index.php',
];

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function acquireSiteLock(absSite, cms) {
  const lockPath = join(absSite, SITE_LOCK_FILE);
  const payload = JSON.stringify({
    pid: process.pid,
    cms,
    startedAt: new Date().toISOString(),
  });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockPath, payload, { flag: 'wx' });
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw error;
      }

      let existing = null;
      try {
        existing = JSON.parse(readFileSync(lockPath, 'utf8'));
      } catch (readError) {
        if (readError.code === 'ENOENT' && attempt === 0) continue;
        // A competing process may still be writing its PID after exclusive creation.
        throw new PlaygroundError(`Could not verify the site lock for ${absSite}`, {
          code: 'site_locked',
          exitCode: EXIT_CODES.CONFLICT,
          retryable: true,
          suggestions: ['Retry after the other process finishes. Check for an incomplete lock if this persists.'],
        });
      }

      if (existing && isProcessAlive(existing.pid)) {
        throw new PlaygroundError(
          `Site directory is already in use by another cms-playground process (PID ${existing.pid}): ${absSite}`,
          {
            code: 'site_locked',
            exitCode: EXIT_CODES.CONFLICT,
            retryable: false,
            suggestions: [
              'Stop the other cms-playground process using this --site directory, or pass a different --site path.',
            ],
          }
        );
      }

      // Stale lock from a dead process — remove and retry once.
      try {
        rmSync(lockPath, { force: true });
      } catch {}

      if (attempt === 1) {
        throw new PlaygroundError(`Could not acquire site lock for ${absSite}`, {
          code: 'site_locked',
          exitCode: EXIT_CODES.CONFLICT,
          retryable: true,
        });
      }
    }
  }

  let released = false;

  return {
    lockPath,
    release() {
      if (released) {
        return;
      }
      released = true;

      try {
        if (!existsSync(lockPath)) {
          return;
        }
        const current = JSON.parse(readFileSync(lockPath, 'utf8'));
        if (current?.pid === process.pid) {
          rmSync(lockPath, { force: true });
        }
      } catch {
        // Ignore cleanup errors.
      }
    },
  };
}

function assertSafeResetTarget(absSite) {
  const forbidden = new Set([dirname(absSite), resolve(homedir()), resolve(tmpdir())]);

  if (forbidden.has(absSite)) {
    throw new PlaygroundError(`Refusing to --reset protected directory: ${absSite}`, {
      code: 'unsafe_site_reset',
      exitCode: EXIT_CODES.VALIDATION,
      suggestions: ['Pass a dedicated subdirectory for --site=<dir> when using --reset.'],
    });
  }

  if (!existsSync(absSite)) {
    return;
  }

  if (!lstatSync(absSite).isDirectory()) {
    throw new PlaygroundError(`--site path is not a directory: ${absSite}`, {
      code: 'unsafe_site_reset',
      exitCode: EXIT_CODES.VALIDATION,
    });
  }

  if (existsSync(join(absSite, '.git'))) {
    throw new PlaygroundError(
      `Refusing to --reset a Git repository directory: ${absSite}`,
      {
        code: 'unsafe_site_reset',
        exitCode: EXIT_CODES.VALIDATION,
        suggestions: ['Use a dedicated site directory outside your Git repository for --site --reset.'],
      }
    );
  }

  const entries = readdirSync(absSite).filter((name) => name !== SITE_LOCK_FILE);

  if (entries.length === 0) {
    return;
  }

  const looksLikeCmsSite = RECOGNIZED_SITE_MARKERS.some((marker) =>
    existsSync(join(absSite, marker))
  );

  if (!looksLikeCmsSite) {
    throw new PlaygroundError(
      `Refusing to --reset "${absSite}" because it is non-empty and does not look like a CMS Playground site directory`,
      {
        code: 'unsafe_site_reset',
        exitCode: EXIT_CODES.VALIDATION,
        suggestions: [
          'Verify the --site path or clear the directory manually before initializing it.',
        ],
      }
    );
  }
}

function clearSiteContentsExceptLock(absSite) {
  for (const entry of readdirSync(absSite)) {
    if (entry === SITE_LOCK_FILE) {
      continue;
    }
    rmSync(join(absSite, entry), { recursive: true, force: true });
  }
}

/**
 * Shared site bootstrap: loads blueprint (if any), boots PHP-WASM, mounts/unpacks the CMS,
 * applies mountsBeforeInstall -> adapter.configure() -> mounts -> blueprint steps.
 */
async function bootSite({
  adapter,
  version = null,
  phpVersion = null,
  url = 'http://127.0.0.1:8790',
  site = null,
  reset = false,
  stageDir = null,
  allowCli = false,
  sharedRoot = false,
  remoteMount = null,
  remoteBranch = null,
  remoteOptions = {},
  mountsBeforeInstall = [],
  mounts = [],
  autoMount = null,
  blueprintSource = null,
  verbosity = 'normal',
  quiet = false,
  log = (msg) => console.log(msg),
}) {
  if (!adapter) {
    throw new PlaygroundError('A CMS adapter is required', {
      code: 'missing_cms',
      exitCode: EXIT_CODES.VALIDATION,
    });
  }

  const effectiveVerbosity = quiet ? 'quiet' : verbosity;
  const statusLog = effectiveVerbosity === 'quiet' ? () => {} : log;
  const debugLog = effectiveVerbosity === 'debug' ? log : () => {};

  let loadedBlueprint = null;

  if (blueprintSource) {
    loadedBlueprint = await loadBlueprint(blueprintSource);
  }

  const effectivePhp = phpVersion
    ?? loadedBlueprint?.blueprint?.preferredVersions?.php
    ?? adapter.defaultPhp
    ?? '8.4';
  const effectiveVersion = version
    ?? loadedBlueprint?.blueprint?.preferredVersions?.[adapter.name]
    ?? adapter.defaultVersion;

  if (adapter.supportedPhp && !adapter.supportedPhp.includes(String(effectivePhp))) {
    throw new PlaygroundError(
      `${adapter.label} does not support PHP ${effectivePhp}. Supported: ${adapter.supportedPhp.join(', ')}`,
      {
        code: 'invalid_php_version',
        exitCode: EXIT_CODES.VALIDATION,
        recovery: `cms-playground start --${adapter.name} --php=${adapter.defaultPhp ?? adapter.supportedPhp[0]}`,
        suggestions: [`Supported PHP versions for ${adapter.label}: ${adapter.supportedPhp.join(', ')}`],
      }
    );
  }

  const absSite = site ? resolve(site) : null;

  if (reset && !absSite) {
    throw new PlaygroundError('--reset requires --site=<dir>', {
      code: 'missing_option',
      exitCode: EXIT_CODES.VALIDATION,
      recovery: `cms-playground start --${adapter.name} --site=./my-site --reset`,
      suggestions: ['Pass --site=<dir> together with --reset to re-initialize a persistent site directory.'],
    });
  }

  if (absSite) {
    if (reset) {
      assertSafeResetTarget(absSite);
      mkdirSync(absSite, { recursive: true });
    } else if (!existsSync(absSite)) {
      if (remoteMount) {
        mkdirSync(absSite, { recursive: true });
      } else {
        throw new PlaygroundError(`Site directory does not exist: ${absSite}`, {
          code: 'site_not_found',
          exitCode: EXIT_CODES.NOT_FOUND,
          suggestions: ['Verify the --site directory path or omit --site to boot a fresh CMS bundle.'],
        });
      }
    }
  }

  const password = randomPassword();

  let detectedAutoMount = null;

  if (autoMount) {
    if (typeof adapter.detectAutoMount !== 'function') {
      throw new PlaygroundError(`${adapter.label} adapter does not support --auto-mount`, {
        code: 'unsupported_operation',
        exitCode: EXIT_CODES.VALIDATION,
        suggestions: ['Use --mount=<hostPath>:<vfsPath> instead.'],
      });
    }

    const targetDir = typeof autoMount === 'string' ? resolve(autoMount) : process.cwd();
    detectedAutoMount = await adapter.detectAutoMount(targetDir);

    if (!detectedAutoMount) {
      throw new PlaygroundError(
        `Could not detect a ${adapter.label} extension/plugin/theme in ${targetDir}`,
        {
          code: 'auto_mount_not_found',
          exitCode: EXIT_CODES.NOT_FOUND,
          suggestions: [
            'Pass --cwd=<project-dir> or --auto-mount=<dir> pointing to a valid extension/plugin/theme directory.',
          ],
        }
      );
    }

    statusLog(`Auto-mount detected ${detectedAutoMount.kind} in ${targetDir}`);
  }

  if (loadedBlueprint) {
    validateBlueprintSteps(loadedBlueprint.blueprint, {
      adapterSteps: adapter.blueprintSteps ?? {},
      adapterStepSchemas: adapter.blueprintStepSchemas ?? {},
      source: blueprintSource,
    });
  }

  const siteLock = absSite ? acquireSiteLock(absSite, adapter.name) : null;
  let php = null;
  let upperDir = null;
  let preparedDirUsed = null;
  let stagingDir = null;
  let ephemeralRootDir = null;
  let remoteTempDir = null;
  let remoteSession = null;
  let remotePullResult = null;
  let rootHostDir = absSite ?? stageDir ?? null;
  let rootMountHandler = null;

  const releaseAll = ({ keepRemoteSite = false } = {}) => {
    siteLock?.release();
    if (upperDir) {
      const dirToClean = upperDir;
      upperDir = null;
      removeDirForce(dirToClean);
    }
    if (stagingDir) {
      const dirToClean = stagingDir;
      stagingDir = null;
      removeDirForce(dirToClean);
    }
    if (ephemeralRootDir) {
      const dirToClean = ephemeralRootDir;
      ephemeralRootDir = null;
      removeDirForce(dirToClean);
    }
    if (remoteTempDir && !keepRemoteSite) {
      const dirToClean = remoteTempDir;
      remoteTempDir = null;
      removeDirForce(dirToClean);
    }
  };

  try {
    if (absSite && reset) {
      statusLog(`Resetting site directory ${absSite}...`);
      clearSiteContentsExceptLock(absSite);
    }

    const canUsePreparedCache =
      !absSite &&
      !reset &&
      !stageDir &&
      !remoteMount &&
      mountsBeforeInstall.length === 0 &&
      typeof adapter.reconfigurePrepared === 'function' &&
      typeof adapter.resolvePreparedHint === 'function' &&
      process.env.CMS_PLAYGROUND_DISABLE_PREPARED_CACHE !== '1';

    statusLog(`Booting PHP ${effectivePhp} (WebAssembly)...`);
    const cacheDirForPrepared = canUsePreparedCache ? getCacheDir(adapter.name) : null;
    const preparedHint = canUsePreparedCache
      ? await Promise.resolve(adapter.resolvePreparedHint({ version: effectiveVersion, cacheDir: cacheDirForPrepared })).catch(() => null)
      : null;

    const preparedHit =
      canUsePreparedCache && preparedHint
        ? findPreparedSite({
            cacheDir: cacheDirForPrepared,
            cms: adapter.name,
            version: preparedHint.version,
            phpVersion: String(effectivePhp),
            fingerprint: preparedHint.fingerprint,
          })
        : null;

    const [{ PHPRequestHandler, createNodeFsMountHandler }, bootedPhp, preloadedPack] = await Promise.all([
      loadPhpWasm(),
      bootPhp({ phpVersion: String(effectivePhp), extensions: adapter.phpExtensions }),
      preparedHit ? loadHotPackAsync(preparedHit.preparedDir) : Promise.resolve(null),
    ]);
    php = bootedPhp;

    let bundle = null;
    let info = {};

    const ensureEphemeralRootMounted = async () => {
      if (!absSite && !stageDir && (sharedRoot || (allowCli && adapter.cliEntrypoint))) {
        ephemeralRootDir = mkdtempSync(join(tmpdir(), `cms-pg-site-${adapter.name}-`));
        rootHostDir = ephemeralRootDir;
        await php.mount(DOCUMENT_ROOT, createNodeFsMountHandler(ephemeralRootDir));
      }
    };

    if (preparedHit) {
      debugLog(`Mounting prepared ${adapter.label} ${preparedHit.meta.version} via CoW overlay...`);
      preparedDirUsed = preparedHit.preparedDir;
      upperDir = mkdtempSync(join(tmpdir(), `cms-pg-cow-${adapter.name}-`));
      rootMountHandler = createOverlayFsMountHandler(preparedHit.preparedDir, upperDir, {
        preloadedPack,
        sharedUpper: sharedRoot,
      });
      await php.mount(DOCUMENT_ROOT, rootMountHandler);
      php.chdir(DOCUMENT_ROOT);
      bundle = {
        version: preparedHit.meta.version,
        ...(preparedHit.meta.bundleMeta ?? {}),
      };
      statusLog(`Configuring ${adapter.label}...`);
      info =
        (await adapter.reconfigurePrepared({
          php,
          documentRoot: DOCUMENT_ROOT,
          url,
          preparedUrl: preparedHit.meta.preparedUrl ?? 'http://127.0.0.1:8790',
          password: preparedHit.meta.credentials?.password ?? password,
          preparedCredentials: preparedHit.meta.credentials ?? null,
          bundle,
          log: statusLog,
        })) ?? {};
    } else if (canUsePreparedCache) {
      bundle = await adapter.resolveBundle({ version: effectiveVersion, cacheDir: cacheDirForPrepared, log: statusLog });
      const freshHint = await Promise.resolve(
        adapter.resolvePreparedHint({ version: bundle.version ?? effectiveVersion, cacheDir: cacheDirForPrepared })
      ).catch(() => null);

      if (freshHint?.fingerprint) {
        stagingDir = createPreparedStagingDir(cacheDirForPrepared);
        const unmountStaging = await php.mount(DOCUMENT_ROOT, createNodeFsMountHandler(stagingDir));

        if (bundle.zipBytes) {
          statusLog(`Unpacking ${adapter.label} ${bundle.version ?? effectiveVersion}...`);
          await unpackZip(php, bundle.zipBytes, bundle.extractTo ?? DOCUMENT_ROOT);
        }

        php.chdir(DOCUMENT_ROOT);
        statusLog(`Configuring ${adapter.label}...`);
        const preparedUrl = 'http://127.0.0.1:8790';
        const preparedPassword = randomPassword();
        const preparedInfo =
          (await adapter.configure({
            php,
            documentRoot: DOCUMENT_ROOT,
            url: preparedUrl,
            password: preparedPassword,
            site: null,
            bundle,
            log: statusLog,
          })) ?? {};

        // Pre-warm compiled CMS caches (DI containers, Twig/Fluid templates, autoloader maps) once.
        try {
          const warmupHandler = new PHPRequestHandler({
            php,
            documentRoot: DOCUMENT_ROOT,
            absoluteUrl: preparedUrl,
            cookieStore: false,
            getFileNotFoundAction: (relativePath) => adapter.getFileNotFoundAction(relativePath),
          });
          await warmupHandler.request({
            url: adapter.warmupPath ?? '/',
            method: 'GET',
            headers: { host: '127.0.0.1:8790' },
          });
        } catch {
          // Best-effort warmup; never fail prepared-site build.
        }

        php.chdir('/');
        if (typeof unmountStaging === 'function') {
          await unmountStaging();
        }

        const preparedCredentials = {
          username: preparedInfo.username ?? 'admin',
          password: preparedInfo.password ?? preparedPassword,
        };

        const committed = commitPreparedSite({
          stagingDir,
          cacheDir: cacheDirForPrepared,
          cms: adapter.name,
          version: freshHint.version,
          phpVersion: String(effectivePhp),
          fingerprint: freshHint.fingerprint,
          bundleMeta: freshHint.bundleMeta ?? {},
          preparedUrl,
          credentials: preparedCredentials,
        });
        stagingDir = null;

        // Record hot lower-layer files from one clean request into `.cms-playground-hot.pack`.
        const recordUpperDir = mkdtempSync(join(tmpdir(), `cms-pg-pack-${adapter.name}-`));
        try {
          const recorder = {
            dirs: new Map(),
            files: new Map(),
            misses: new Set(),
            dirEntries: new Map(),
          };
          const unmountRec = await php.mount(
            DOCUMENT_ROOT,
            createOverlayFsMountHandler(committed.preparedDir, recordUpperDir, { recorder })
          );
          php.chdir(DOCUMENT_ROOT);
          const recHandler = new PHPRequestHandler({
            php,
            documentRoot: DOCUMENT_ROOT,
            absoluteUrl: 'http://127.0.0.1:8790',
            cookieStore: false,
            getFileNotFoundAction: (relativePath) => adapter.getFileNotFoundAction(relativePath),
          });
          await recHandler.request({
            url: adapter.warmupPath ?? '/',
            method: 'GET',
            headers: { host: '127.0.0.1:8790' },
          });
          php.chdir('/');
          if (typeof unmountRec === 'function') {
            await unmountRec();
          }
          writeHotPack(committed.preparedDir, recorder);
        } catch {
          // Best-effort hot-pack generation.
          try {
            php.chdir('/');
          } catch {}
        } finally {
          removeDirForce(recordUpperDir);
        }

        const freshPack = await loadHotPackAsync(committed.preparedDir);
        preparedDirUsed = committed.preparedDir;
        upperDir = mkdtempSync(join(tmpdir(), `cms-pg-cow-${adapter.name}-`));
        rootMountHandler = createOverlayFsMountHandler(committed.preparedDir, upperDir, {
          preloadedPack: freshPack,
          sharedUpper: sharedRoot,
        });
        await php.mount(
          DOCUMENT_ROOT,
          rootMountHandler
        );
        php.chdir(DOCUMENT_ROOT);
        info =
          (await adapter.reconfigurePrepared({
            php,
            documentRoot: DOCUMENT_ROOT,
            url,
            preparedUrl: committed.meta.preparedUrl ?? preparedUrl,
            password: committed.meta.credentials?.password ?? preparedCredentials.password,
            preparedCredentials: committed.meta.credentials ?? preparedCredentials,
            bundle,
            log: statusLog,
          })) ?? {};
      } else {
        await ensureEphemeralRootMounted();
        if (bundle.zipBytes) {
          statusLog(`Unpacking ${adapter.label} ${bundle.version ?? effectiveVersion}...`);
          await unpackZip(php, bundle.zipBytes, bundle.extractTo ?? DOCUMENT_ROOT);
        }
        php.chdir(DOCUMENT_ROOT);
        statusLog(`Configuring ${adapter.label}...`);
        info =
          (await adapter.configure({
            php,
            documentRoot: DOCUMENT_ROOT,
            url,
            password,
            site: null,
            bundle,
            log: statusLog,
          })) ?? {};
      }
    } else if (remoteMount) {
      const remoteWorkDir = absSite
        ? absSite
        : (remoteTempDir = mkdtempSync(join(tmpdir(), `cms-pg-remote-${adapter.name}-`)));
      rootHostDir = remoteWorkDir;

      remoteSession = createRemoteSyncSession({
        remoteMount,
        branch: remoteBranch ?? undefined,
        adapter,
        siteDir: remoteWorkDir,
        providerOptions: remoteOptions,
        log: statusLog,
      });

      await php.mount(DOCUMENT_ROOT, createNodeFsMountHandler(remoteWorkDir));

      const hasCmsCore =
        existsSync(join(remoteWorkDir, 'index.php')) ||
        existsSync(join(remoteWorkDir, 'public', 'index.php'));

      statusLog(`Pulling remote state from ${remoteSession.location.formatted}...`);
      remotePullResult = await remoteSession.pull({
        async beforeApply(manifest) {
          if (hasCmsCore) return;
          const cacheDir = getCacheDir(adapter.name);
          bundle = await adapter.resolveBundle({ version: effectiveVersion, cacheDir, log: statusLog });
          if (!bundle?.zipBytes) return;

          statusLog(`Unpacking ${adapter.label} ${bundle.version ?? effectiveVersion}...`);
          if (!Object.keys(manifest?.files ?? {}).length) {
            await unpackZip(php, bundle.zipBytes, bundle.extractTo ?? DOCUMENT_ROOT);
            return;
          }

          // A restore skips the installer. Put the core in place without seeding
          // sample content that was removed from the saved site.
          const extractTo = '/tmp/remote-bundle';
          await unpackZip(php, bundle.zipBytes, extractTo);
          await moveDirectoryContents(php, extractTo, DOCUMENT_ROOT, {
            unwrapSingleDir: true,
            skipExisting: true,
            exclude: remoteSession.statePaths,
          });
        },
      });
      const hasPulledState = Object.keys(remotePullResult.manifest?.files ?? {}).length > 0;

      php.chdir(DOCUMENT_ROOT);

      if (mountsBeforeInstall.length > 0) {
        debugLog(`Mounting ${mountsBeforeInstall.length} pre-install director${mountsBeforeInstall.length === 1 ? 'y' : 'ies'}...`);
        await mountDirectories(php, mountsBeforeInstall);
      }

      statusLog(`Configuring ${adapter.label}...`);
      info =
        (await adapter.configure({
          php,
          documentRoot: DOCUMENT_ROOT,
          url,
          password,
          site: hasCmsCore || hasPulledState ? remoteWorkDir : null,
          remote: true,
          bundle,
          log: statusLog,
        })) ?? {};

      remoteSession.setPhp(php, DOCUMENT_ROOT, info.remoteStatePaths);
    } else {
      if (absSite && !reset) {
        statusLog(`Mounting local site ${absSite}...`);
        await php.mount(DOCUMENT_ROOT, createNodeFsMountHandler(absSite));
      } else {
        const mountHostDir = absSite ?? stageDir;
        if (mountHostDir) {
          await php.mount(DOCUMENT_ROOT, createNodeFsMountHandler(mountHostDir));
        } else {
          await ensureEphemeralRootMounted();
        }

        const cacheDir = getCacheDir(adapter.name);
        bundle = await adapter.resolveBundle({ version: effectiveVersion, cacheDir, log: statusLog });

        if (bundle.zipBytes) {
          statusLog(`Unpacking ${adapter.label} ${bundle.version ?? effectiveVersion}...`);
          await unpackZip(php, bundle.zipBytes, bundle.extractTo ?? DOCUMENT_ROOT);
        }
      }

      php.chdir(DOCUMENT_ROOT);

      if (mountsBeforeInstall.length > 0) {
        debugLog(`Mounting ${mountsBeforeInstall.length} pre-install director${mountsBeforeInstall.length === 1 ? 'y' : 'ies'}...`);
        await mountDirectories(php, mountsBeforeInstall);
      }

      statusLog(`Configuring ${adapter.label}...`);
      info =
        (await adapter.configure({
          php,
          documentRoot: DOCUMENT_ROOT,
          url,
          password,
          site: reset ? null : absSite,
          bundle,
          log: statusLog,
        })) ?? {};
    }

    if (absSite && reset) {
      writeFileSync(
        join(absSite, SITE_MARKER_FILE),
        JSON.stringify(
          {
            cms: adapter.name,
            version: bundle?.version ?? effectiveVersion,
            initializedAt: new Date().toISOString(),
          },
          null,
          2
        ) + '\n'
      );
    }

    const postInstallMounts = [...(detectedAutoMount?.mounts ?? []), ...mounts];

    if (postInstallMounts.length > 0) {
      debugLog(`Mounting ${postInstallMounts.length} director${postInstallMounts.length === 1 ? 'y' : 'ies'}...`);
      await mountDirectories(php, postInstallMounts);
    }

    if (typeof detectedAutoMount?.postMount === 'function') {
      await detectedAutoMount.postMount({ php, documentRoot: DOCUMENT_ROOT, url, log: statusLog });
    }

    const handler = new PHPRequestHandler({
      php,
      documentRoot: DOCUMENT_ROOT,
      absoluteUrl: url,
      cookieStore: false,
      getFileNotFoundAction: (relativePath) => adapter.getFileNotFoundAction(relativePath),
    });

    if (loadedBlueprint) {
      await runBlueprint(
        loadedBlueprint.blueprint,
        {
          php,
          handler,
          documentRoot: DOCUMENT_ROOT,
          url,
          baseUrl: loadedBlueprint.baseUrl,
          runPhp: (code) => runPhpCode(php, code),
          log: statusLog,
        },
        adapter.blueprintSteps ?? {}
      );
    }

    const allMounts = [...mountsBeforeInstall, ...postInstallMounts].map(({ hostPath, vfsPath }) => ({
      hostPath: resolve(hostPath),
      vfsPath,
    }));

    return {
      php,
      handler,
      bundle,
      info,
      password,
      loadedBlueprint,
      detectedAutoMount,
      mounts: allMounts,
      rootHostDir,
      rootMountHandler,
      preparedDir: preparedDirUsed,
      upperDir,
      remoteSession,
      remotePullResult,
      effectivePhp: String(effectivePhp),
      effectiveVersion,
      statusLog,
      debugLog,
      releaseSiteLock: releaseAll,
    };
  } catch (error) {
    try {
      php?.exit();
    } catch {}
    releaseAll();
    throw error;
  }
}

function closeHttpServer(server) {
  return new Promise((done) => {
    server.close(() => done());
    server.closeAllConnections?.();
  });
}

function listenOnce(server, listenPort, host) {
  return new Promise((resolveListen, rejectListen) => {
    const onError = (err) => {
      server.off('listening', onListening);
      rejectListen(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolveListen();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(listenPort, host);
  });
}

async function listenWithFallback(server, { port, host, autoPortFallback, adapter, quiet, log }) {
  try {
    await listenOnce(server, port, host);
    return server.address()?.port ?? port;
  } catch (error) {
    if (error?.code !== 'EADDRINUSE' || !autoPortFallback || port === 0) {
      if (error?.code === 'EADDRINUSE') {
        const cmsFlag = adapter?.name ? `--${adapter.name}` : '--joomla';
        throw new PlaygroundError(`Port ${port} on ${host} is already in use`, {
          code: 'port_in_use',
          exitCode: EXIT_CODES.CONFLICT,
          retryable: false,
          recovery: `cms-playground start ${cmsFlag} --port=0`,
          suggestions: ['Pass --port=0 to bind an ephemeral free port, or choose another --port.'],
          cause: error,
        });
      }
      throw error;
    }

    const candidates = [];
    const maxCandidate = Math.min(port + 20, 65535);
    for (let nextPort = port + 1; nextPort <= maxCandidate; nextPort++) {
      candidates.push(nextPort);
    }
    candidates.push(0);

    for (const candidate of candidates) {
      try {
        await listenOnce(server, candidate, host);
        const boundPort = server.address()?.port ?? candidate;
        if (!quiet) {
          log(`Port ${port} is in use; using port ${boundPort} instead.`);
        }
        return boundPort;
      } catch (retryError) {
        if (retryError?.code === 'EADDRINUSE' && candidate !== 0) {
          continue;
        }
        if (retryError?.code === 'EADDRINUSE') {
          const cmsFlag = adapter?.name ? `--${adapter.name}` : '--joomla';
          throw new PlaygroundError(`Port ${port} on ${host} is already in use`, {
            code: 'port_in_use',
            exitCode: EXIT_CODES.CONFLICT,
            retryable: false,
            recovery: `cms-playground start ${cmsFlag} --port=0`,
            suggestions: ['Pass --port=0 to bind an ephemeral free port, or choose another --port.'],
            cause: retryError,
          });
        }
        throw retryError;
      }
    }
  }
}

async function resolvePublisherOrThrow(targetName) {
  const { getPublisher, listPublishers } = await loadStaticModule();
  const name = targetName ?? 'local';
  const publisher = getPublisher(name);

  if (!publisher) {
    const available = listPublishers().map((p) => p.name).join(', ') || '(none)';
    throw new PlaygroundError(`Unknown publish target "${name}". Available targets: ${available}`, {
      code: 'invalid_option',
      exitCode: EXIT_CODES.VALIDATION,
      suggestions: [`Specify one of: ${available}`],
    });
  }

  return publisher;
}

/**
 * Creates a unified in-process request dispatcher shared by the HTTP server and static exporter.
 */
function createSiteDispatcher({ adapter, handler, bundle, staticCacheDir, serialized, dispatchPhp = null }) {
  return async ({ url, method = 'GET', headers = {}, body = undefined }) => {
    if (adapter.serveStatic && ['GET', 'HEAD'].includes(method)) {
      const staticResult = await adapter.serveStatic({
        request: { url, method, headers },
        bundle,
        cacheDir: staticCacheDir,
      });

      if (staticResult) {
        return {
          status: staticResult.status ?? 200,
          headers: staticResult.headers ?? {},
          body: staticResult.body instanceof Uint8Array ? staticResult.body : new Uint8Array(staticResult.body ?? []),
          isStatic: true,
        };
      }
    }

    if (dispatchPhp) {
      return await dispatchPhp({ url, method, headers, body });
    }

    const phpResponse = await serialized(() =>
      handler.request({
        url,
        method,
        headers,
        body: body && body.length ? new Uint8Array(body) : undefined,
      })
    );

    return {
      status: phpResponse.httpStatusCode,
      headers: phpResponse.headers,
      body: phpResponse.bytes,
      isStatic: false,
    };
  };
}

/**
 * Boots a CMS adapter in PHP-WASM and serves it over HTTP on localhost.
 */
export async function startPlayground({
  adapter,
  version = null,
  phpVersion = null,
  port = 8790,
  autoPortFallback = false,
  host = '127.0.0.1',
  listen = true,
  site = null,
  reset = false,
  remoteMount = null,
  remoteBranch = null,
  remoteOptions = {},
  syncOnExit = false,
  mountsBeforeInstall = [],
  mounts = [],
  autoMount = null,
  blueprintSource = null,
  publishStatic: publishStaticOptions = null,
  autoLogin = false,
  workers = 1,
  verbosity = 'normal',
  quiet = false,
  log = (msg) => console.log(msg),
} = {}) {
  const workerCount = resolveWorkerCount(workers);
  if (autoLogin && typeof adapter?.autoLogin !== 'function') {
    throw new PlaygroundError(`${adapter?.label ?? 'This CMS'} adapter does not support --login auto-login`, {
      code: 'unsupported_operation',
      exitCode: EXIT_CODES.VALIDATION,
      suggestions: ['Start without --login and sign in manually with the printed Admin URL and credentials.'],
    });
  }
  const publishConfig = publishStaticOptions
    ? {
        outputDir: typeof publishStaticOptions === 'string'
          ? publishStaticOptions
          : (publishStaticOptions.outputDir ?? './dist'),
        target: typeof publishStaticOptions === 'object' ? (publishStaticOptions.target ?? 'local') : 'local',
        baseUrl: typeof publishStaticOptions === 'object' ? (publishStaticOptions.baseUrl ?? null) : null,
        clean: typeof publishStaticOptions === 'object' ? Boolean(publishStaticOptions.clean) : false,
        maxPages: typeof publishStaticOptions === 'object' ? (publishStaticOptions.maxPages ?? 500) : 500,
        exclude: typeof publishStaticOptions === 'object' ? (publishStaticOptions.exclude ?? []) : [],
        seeds: typeof publishStaticOptions === 'object' ? (publishStaticOptions.seeds ?? []) : [],
        writeManifest: typeof publishStaticOptions === 'object' ? publishStaticOptions.writeManifest !== false : true,
        space: typeof publishStaticOptions === 'object' ? (publishStaticOptions.space ?? null) : null,
        team: typeof publishStaticOptions === 'object' ? (publishStaticOptions.team ?? null) : null,
        access: typeof publishStaticOptions === 'object' ? (publishStaticOptions.access ?? null) : null,
        branch: typeof publishStaticOptions === 'object' ? (publishStaticOptions.branch ?? null) : null,
        message: typeof publishStaticOptions === 'object' ? (publishStaticOptions.message ?? null) : null,
        dryRun: typeof publishStaticOptions === 'object' ? Boolean(publishStaticOptions.dryRun) : false,
        token: typeof publishStaticOptions === 'object' ? (publishStaticOptions.token ?? null) : null,
        apiUrl: typeof publishStaticOptions === 'object' ? (publishStaticOptions.apiUrl ?? null) : null,
        profile: typeof publishStaticOptions === 'object' ? (publishStaticOptions.profile ?? null) : null,
        claimToken: typeof publishStaticOptions === 'object' ? (publishStaticOptions.claimToken ?? null) : null,
        execFile: typeof publishStaticOptions === 'object' ? (publishStaticOptions.execFile ?? null) : null,
      }
    : null;

  const publisher = publishConfig ? await resolvePublisherOrThrow(publishConfig.target) : null;

  let handleRequest = null;
  let server = null;
  let boundPort = port || 8790;

  if (listen) {
    server = http.createServer((request, response) => {
      if (!handleRequest) {
        response.statusCode = 503;
        response.end(request.method === 'HEAD' ? undefined : 'Playground is starting...');
        return;
      }

      return handleRequest(request, response);
    });

    boundPort = await listenWithFallback(server, {
      port,
      host,
      autoPortFallback,
      adapter,
      quiet: quiet || verbosity === 'quiet',
      log,
    });
  }

  const boundUrl = `http://${host}:${boundPort}`;

  let booted;
  try {
    booted = await bootSite({
      adapter,
      version,
      phpVersion,
      url: boundUrl,
      site,
      reset,
      allowCli: true,
      sharedRoot: workerCount > 1,
      remoteMount,
      remoteBranch,
      remoteOptions,
      mountsBeforeInstall,
      mounts,
      autoMount,
      blueprintSource,
      verbosity,
      quiet,
      log,
    });
  } catch (error) {
    if (server) {
      await closeHttpServer(server);
    }
    throw error;
  }

  const {
    php,
    handler,
    bundle,
    info,
    password,
    loadedBlueprint,
    effectivePhp,
    effectiveVersion,
    statusLog,
  } = booted;

  let workerPool = null;
  try {
    const serialized = createRequestQueue();
    if (workerCount > 1) {
      workerPool = await createWorkerPool({
        count: workerCount,
        primaryHandler: handler,
        adapter,
        url: boundUrl,
        workerConfig: {
          phpVersion: effectivePhp,
          extensions: adapter.phpExtensions ?? [],
          documentRoot: DOCUMENT_ROOT,
          url: boundUrl,
          rootMode: booted.preparedDir && booted.upperDir ? 'overlay' : 'nodefs',
          preparedDir: booted.preparedDir,
          upperDir: booted.upperDir,
          rootHostDir: booted.rootHostDir,
          mounts: booted.mounts,
        },
        debugLog: booted.debugLog,
      });
    }
    const staticCacheDir = adapter.serveStatic ? getCacheDir(adapter.name) : null;
    const dispatch = createSiteDispatcher({
      adapter,
      handler,
      bundle,
      staticCacheDir,
      serialized,
      dispatchPhp: workerPool ? workerPool.dispatchPhp : null,
    });
    let isClosing = false;
    let publishInProgress = false;
    let lastPublish = null;

    const runExclusive = workerPool ? workerPool.runOnPrimary : serialized;

    const triggerSync = booted.remoteSession
      ? async ({ direction = 'push', force = false, dryRun = false, message = null } = {}) => {
          if (isClosing) {
            throw new PlaygroundError('Playground instance is shutting down', {
              code: 'instance_closed',
              exitCode: EXIT_CODES.CONFLICT,
            });
          }
          return await runExclusive(() =>
            booted.remoteSession.sync({ direction, force, dryRun, message })
          );
        }
      : null;

    const triggerPublish = async (overrides = {}) => {
      const cfg = publishConfig
        ? { ...publishConfig, ...overrides }
        : {
            outputDir: overrides.outputDir ?? './dist',
            target: overrides.target ?? 'local',
            baseUrl: overrides.baseUrl ?? null,
            clean: Boolean(overrides.clean),
            maxPages: overrides.maxPages ?? 500,
            exclude: overrides.exclude ?? [],
            seeds: overrides.seeds ?? [],
            writeManifest: overrides.writeManifest !== false,
            space: overrides.space ?? null,
            team: overrides.team ?? null,
            access: overrides.access ?? null,
            branch: overrides.branch ?? null,
            message: overrides.message ?? null,
            dryRun: Boolean(overrides.dryRun),
            token: overrides.token ?? null,
            apiUrl: overrides.apiUrl ?? null,
            profile: overrides.profile ?? null,
            claimToken: overrides.claimToken ?? null,
            execFile: overrides.execFile ?? null,
          };
      const activePublisher = overrides.target
        ? await resolvePublisherOrThrow(overrides.target)
        : (publisher ?? await resolvePublisherOrThrow(cfg.target));

      if (publishInProgress) {
        throw new Error('Publish already in progress');
      }

      publishInProgress = true;
      try {
        const { exportStaticSite } = await loadStaticModule();
        const exported = await exportStaticSite({
          dispatch,
          adapter,
          version: bundle?.version ?? effectiveVersion,
          phpVersion: effectivePhp,
          siteUrl: boundUrl,
          baseUrl: cfg.baseUrl,
          seeds: cfg.seeds,
          exclude: cfg.exclude,
          maxPages: cfg.maxPages,
          php,
          documentRoot: DOCUMENT_ROOT,
          log: statusLog,
        });

        const published = await activePublisher.publish({
          files: exported.files,
          manifest: exported.manifest,
          options: {
            outputDir: cfg.outputDir,
            clean: cfg.clean,
            writeManifest: cfg.writeManifest,
            space: cfg.space,
            team: cfg.team,
            access: cfg.access,
            branch: cfg.branch,
            message: cfg.message,
            dryRun: cfg.dryRun,
            token: cfg.token,
            apiUrl: cfg.apiUrl,
            profile: cfg.profile,
            claimToken: cfg.claimToken,
            execFile: cfg.execFile,
          },
          log: statusLog,
        });

        lastPublish = {
          ok: true,
          target: published.target,
          outputDir: published.outputDir ?? null,
          url: published.url ?? null,
          ...(published.versionUrl !== undefined ? { versionUrl: published.versionUrl } : {}),
          ...(published.versionId !== undefined ? { versionId: published.versionId } : {}),
          ...(published.spaceId !== undefined ? { spaceId: published.spaceId } : {}),
          ...(published.dryRun !== undefined ? { dryRun: published.dryRun } : {}),
          pages: exported.manifest.stats.pages,
          assets: exported.manifest.stats.assets,
          filesWritten: published.filesWritten,
          filesDeleted: published.filesDeleted ?? 0,
          totalBytes: published.bytes,
          durationMs: exported.manifest.stats.durationMs,
          warnings: exported.manifest.stats.warnings,
          errors: exported.manifest.stats.errors,
          diff: published.diff ?? null,
          generatedAt: exported.manifest.generatedAt,
        };

        return { ...lastPublish, manifest: exported.manifest };
      } finally {
        publishInProgress = false;
      }
    };

    handleRequest = async (request, response) => {
      if (isClosing) {
        response.statusCode = 503;
        response.setHeader('content-type', 'text/plain; charset=utf-8');
        response.end(request.method === 'HEAD' ? undefined : 'Server is shutting down.\n');
        return;
      }

      const started = performance.now();

      try {
        const parsedUrl = new URL(request.url, boundUrl);

        if (autoLogin && (parsedUrl.pathname === '/__login' || parsedUrl.pathname === '/__login/')) {
          if (request.method !== 'GET' && request.method !== 'HEAD') {
            response.statusCode = 405;
            response.setHeader('allow', 'GET, HEAD');
            response.end('Method Not Allowed');
            return;
          }

          const effectiveUsername = info.username ?? 'admin';
          const effectivePassword = info.password ?? password;
          if (!effectivePassword || effectivePassword === '(unchanged)') {
            response.statusCode = 400;
            response.setHeader('content-type', 'text/plain; charset=utf-8');
            response.end('Auto-login is unavailable for unmanaged --site directories without generated credentials.\n');
            return;
          }

          const loginRes = await adapter.autoLogin({
            dispatch,
            url: boundUrl,
            username: effectiveUsername,
            password: effectivePassword,
            php,
            documentRoot: DOCUMENT_ROOT,
          });

          if (loginRes?.cookies?.length) {
            response.setHeader('set-cookie', loginRes.cookies);
          }
          if (loginRes?.location) {
            response.setHeader('location', loginRes.location);
          }
          for (const [k, v] of Object.entries(loginRes?.headers ?? {})) {
            response.setHeader(k, v);
          }

          response.statusCode = loginRes?.status ?? 302;
          response.end(request.method === 'HEAD' ? undefined : (loginRes?.body ?? ''));
          statusLog(`${request.method} /__login ${response.statusCode} ${Math.round(performance.now() - started)} ms`);
          return;
        }

        // Control endpoint for on-demand remote state sync when --remote-mount is active.
        if (booted.remoteSession && (parsedUrl.pathname === '/__sync' || parsedUrl.pathname === '/__sync/')) {
          if (request.method === 'GET') {
            const status = booted.remoteSession.getStatus();
            const { dirty, diff } = booted.remoteSession.getDiff();
            const payload = JSON.stringify({
              enabled: true,
              ...status,
              dirty,
              diff,
            });
            response.statusCode = 200;
            response.setHeader('content-type', 'application/json; charset=utf-8');
            response.end(payload);
            return;
          }

          if (request.method === 'POST') {
            const bodyChunks = [];
            for await (const chunk of request) {
              bodyChunks.push(chunk);
            }
            const rawBody = Buffer.concat(bodyChunks).toString('utf8').trim();
            let syncReq = {};
            if (rawBody) {
              try {
                syncReq = JSON.parse(rawBody);
              } catch {
                response.statusCode = 400;
                response.setHeader('content-type', 'application/json; charset=utf-8');
                response.end(JSON.stringify({ ok: false, error: 'Invalid JSON request body' }));
                return;
              }
            }

            try {
              const result = await triggerSync({
                direction: syncReq.direction ?? 'push',
                force: Boolean(syncReq.force),
                dryRun: Boolean(syncReq.dryRun),
                message: syncReq.message ?? null,
              });
              response.statusCode = 200;
              response.setHeader('content-type', 'application/json; charset=utf-8');
              response.end(JSON.stringify(result));
              statusLog(`POST /__sync 200 ${Math.round(performance.now() - started)} ms (${result.status ?? 'ok'})`);
              return;
            } catch (syncError) {
              if (syncError?.code === 'remote_sync_busy' || syncError?.code === 'remote_conflict') {
                response.statusCode = 409;
                response.setHeader('content-type', 'application/json; charset=utf-8');
                response.end(JSON.stringify({ ok: false, code: syncError.code, error: syncError.message }));
                return;
              }
              if (syncError?.code === 'invalid_sync_direction') {
                response.statusCode = 400;
                response.setHeader('content-type', 'application/json; charset=utf-8');
                response.end(JSON.stringify({ ok: false, code: syncError.code, error: syncError.message }));
                return;
              }
              throw syncError;
            }
          }

          response.statusCode = 405;
          response.setHeader('allow', 'GET, POST');
          response.end('Method Not Allowed');
          return;
        }

        // Control endpoint for on-demand static publishing when --publish-static is active.
        if (publishConfig) {
          if (parsedUrl.pathname === '/__publish' || parsedUrl.pathname === '/__publish/') {
            if (request.method === 'GET') {
              const payload = JSON.stringify({
                enabled: true,
                target: publishConfig.target,
                outputDir: resolve(publishConfig.outputDir),
                baseUrl: publishConfig.baseUrl,
                inProgress: publishInProgress,
                lastPublish,
              });
              response.statusCode = 200;
              response.setHeader('content-type', 'application/json; charset=utf-8');
              response.end(payload);
              return;
            }

            if (request.method === 'POST') {
              if (publishInProgress) {
                response.statusCode = 409;
                response.setHeader('content-type', 'application/json; charset=utf-8');
                response.end(JSON.stringify({ ok: false, error: 'Publish already in progress' }));
                return;
              }

              const result = await triggerPublish();
              const { manifest: _omitManifest, ...summary } = result;
              response.statusCode = 200;
              response.setHeader('content-type', 'application/json; charset=utf-8');
              response.end(JSON.stringify(summary));
              statusLog(`POST /__publish 200 ${Math.round(performance.now() - started)} ms (${summary.filesWritten} files)`);
              return;
            }

            response.statusCode = 405;
            response.setHeader('allow', 'GET, POST');
            response.end('Method Not Allowed');
            return;
          }
        }

        const chunks = [];

        for await (const chunk of request) {
          chunks.push(chunk);
        }

        const headers = Object.fromEntries(
          Object.entries(request.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : value])
        );
        const body = Buffer.concat(chunks);
        const dispatched = await dispatch({
          url: request.url,
          method: request.method,
          headers,
          body: body.length ? new Uint8Array(body) : undefined,
        });

        response.statusCode = dispatched.status;

        for (const [name, value] of Object.entries(dispatched.headers)) {
          response.setHeader(name, value);
        }

        response.end(request.method === 'HEAD' ? undefined : Buffer.from(dispatched.body));
        const suffix = dispatched.isStatic ? ' [static]' : '';
        statusLog(`${request.method} ${request.url} ${dispatched.status} ${Math.round(performance.now() - started)} ms${suffix}`);
      } catch (error) {
        if (!response.headersSent) {
          response.statusCode = 500;
          response.end(request.method === 'HEAD' ? undefined : String(error?.stack ?? error));
        } else if (!response.writableEnded) {
          response.end();
        }
        statusLog(`${request.method} ${request.url} 500 ${error?.message ?? error}`);
      }
    };

    const runCli = async (args = []) => {
      if (!adapter?.cliEntrypoint) {
        throw new PlaygroundError(
          `${adapter?.label ?? 'This CMS'} adapter does not define a CLI entrypoint`,
          {
            code: 'unsupported_operation',
            exitCode: EXIT_CODES.VALIDATION,
            suggestions: ['Use `run-blueprint` with a `runPHP` step instead.'],
          }
        );
      }
      if (isClosing) {
        throw new PlaygroundError('Playground instance is shutting down', {
          code: 'instance_closed',
          exitCode: EXIT_CODES.CONFLICT,
        });
      }

      return await runExclusive(async () => {
        if (isClosing) {
          throw new PlaygroundError('Playground instance is shutting down', {
            code: 'instance_closed',
            exitCode: EXIT_CODES.CONFLICT,
          });
        }

        const cliPhp = await bootPhp({ phpVersion: effectivePhp, extensions: adapter.phpExtensions });
        try {
          if (booted.rootMountHandler) {
            await cliPhp.mount(DOCUMENT_ROOT, booted.rootMountHandler);
          } else if (booted.rootHostDir) {
            const { createNodeFsMountHandler } = await loadPhpWasm();
            await cliPhp.mount(DOCUMENT_ROOT, createNodeFsMountHandler(booted.rootHostDir));
          } else {
            throw new PlaygroundError('Playground instance has no mountable document root for CLI execution', {
              code: 'unsupported_operation',
              exitCode: EXIT_CODES.VALIDATION,
            });
          }

          cliPhp.chdir(DOCUMENT_ROOT);

          if (booted.mounts.length > 0) {
            await mountDirectories(cliPhp, booted.mounts);
          }

          const response = await cliPhp.cli([
            'php',
            `${DOCUMENT_ROOT}/${adapter.cliEntrypoint}`,
            ...args.map(String),
          ]);
          const stdout = await response.stdoutText;
          const stderr = await response.stderrText;

          return {
            exitCode: await response.exitCode,
            stdout,
            stderr,
            version: bundle?.version ?? effectiveVersion,
            phpVersion: effectivePhp,
          };
        } finally {
          try {
            cliPhp.exit();
          } catch {}
        }
      });
    };

    let closePromise;
    async function shutdown() {
      isClosing = true;
      let keepRemoteSite = false;
      try {
        if (server) await closeHttpServer(server);
        if (workerPool) await workerPool.close();
        await serialized(() => {});
        if (syncOnExit && booted.remoteSession) {
          statusLog('Auto-syncing remote state on exit...');
          try {
            await booted.remoteSession.push({ message: 'Auto-sync on exit' });
          } catch (error) {
            keepRemoteSite = true;
            const failure = classifyError(error);
            const recoveryPath = booted.rootHostDir;
            throw new PlaygroundError(
              `Sync on exit failed. ${failure.message} Unsynced site kept at ${recoveryPath}`,
              {
                code: failure.code,
                exitCode: failure.exitCode,
                retryable: failure.retryable,
                recoveryPath,
                suggestions: [
                  'Copy the site to a permanent directory before retrying sync with --site=<copy>.',
                  ...failure.suggestions,
                ],
                cause: failure,
              }
            );
          }
        }
      } finally {
        try {
          php.exit();
        } catch {}
        booted.releaseSiteLock({ keepRemoteSite });
      }
    }

    const landingPage = loadedBlueprint?.blueprint?.landingPage ?? adapter.adminPath ?? '/';

    return {
      url: boundUrl,
      port: boundPort,
      adminUrl: `${boundUrl}${adapter.adminPath ?? '/'}`,
      landingUrl: `${boundUrl}${landingPage}`,
      loginUrl: autoLogin ? `${boundUrl}/__login` : null,
      publishUrl: publishConfig ? `${boundUrl}/__publish` : null,
      publishOutputDir: publishConfig ? resolve(publishConfig.outputDir) : null,
      syncUrl: booted.remoteSession ? `${boundUrl}/__sync` : null,
      remoteMount: booted.remoteSession ? booted.remoteSession.getStatus() : null,
      triggerSync,
      username: info.username ?? 'admin',
      password: info.password ?? password,
      version: bundle?.version ?? effectiveVersion,
      phpVersion: effectivePhp,
      workers: workerCount,
      mounts: booted.mounts,
      php,
      dispatch,
      runCli,
      publish: triggerPublish,
      close() {
        return closePromise ??= shutdown();
      },
    };
  } catch (error) {
    if (workerPool) {
      await workerPool.close().catch(() => {});
    }
    try {
      php.exit();
    } catch {}
    booted.releaseSiteLock?.();
    if (server) {
      await closeHttpServer(server);
    }
    throw error;
  }
}

/**
 * Runs a Blueprint headlessly against a CMS adapter without starting an HTTP server.
 */
export async function runBlueprintHeadless({
  adapter,
  blueprintSource,
  version = null,
  phpVersion = null,
  site = null,
  reset = false,
  mountsBeforeInstall = [],
  mounts = [],
  autoMount = null,
  verbosity = 'normal',
  quiet = false,
  log = (msg) => console.log(msg),
}) {
  if (!blueprintSource) {
    const cmsFlag = adapter?.name ? `--${adapter.name}` : '--joomla';
    throw new PlaygroundError('A --blueprint file or URL is required for run-blueprint', {
      code: 'missing_option',
      exitCode: EXIT_CODES.VALIDATION,
      recovery: `cms-playground run-blueprint ${cmsFlag} --blueprint=./blueprint.json`,
      suggestions: ['Pass --blueprint=<file-or-url> to specify the Blueprint to run.'],
    });
  }

  const booted = await bootSite({
    adapter,
    version,
    phpVersion,
    site,
    reset,
    mountsBeforeInstall,
    mounts,
    autoMount,
    blueprintSource,
    verbosity,
    quiet,
    log,
  });

  try {
    return {
      version: booted.bundle?.version ?? booted.effectiveVersion,
      phpVersion: booted.effectivePhp,
      stepsRun: booted.loadedBlueprint?.blueprint?.steps?.length ?? 0,
      mounts: booted.mounts,
    };
  } finally {
    try {
      booted.php.exit();
    } catch {}
    booted.releaseSiteLock?.();
  }
}

/**
 * Boots a CMS, optionally runs a Blueprint, and exports DOCUMENT_ROOT as a portable zip snapshot.
 */
export async function buildSnapshot({
  adapter,
  outputPath,
  blueprintSource = null,
  version = null,
  phpVersion = null,
  site = null,
  reset = false,
  mountsBeforeInstall = [],
  mounts = [],
  autoMount = null,
  verbosity = 'normal',
  quiet = false,
  log = (msg) => console.log(msg),
}) {
  if (!outputPath) {
    const cmsFlag = adapter?.name ? `--${adapter.name}` : '--joomla';
    throw new PlaygroundError(
      'An --output path (e.g. ./snapshot.zip) is required for build-snapshot',
      {
        code: 'missing_option',
        exitCode: EXIT_CODES.VALIDATION,
        recovery: `cms-playground build-snapshot ${cmsFlag} --output=./snapshot.zip`,
        suggestions: ['Pass --output=<path.zip> to specify where to write the snapshot archive.'],
      }
    );
  }

  const booted = await bootSite({
    adapter,
    version,
    phpVersion,
    site,
    reset,
    mountsBeforeInstall,
    mounts,
    autoMount,
    blueprintSource,
    verbosity,
    quiet,
    log,
  });

  try {
    const absOutput = resolve(outputPath);

    booted.statusLog(`Packing snapshot to ${absOutput}...`);
    const zipBytes = await packZip(booted.php, DOCUMENT_ROOT);

    mkdirSync(dirname(absOutput), { recursive: true });
    writeFileSync(absOutput, zipBytes);

    return {
      outputPath: absOutput,
      bytes: zipBytes.byteLength,
      version: booted.bundle?.version ?? booted.effectiveVersion,
      phpVersion: booted.effectivePhp,
      mounts: booted.mounts,
    };
  } finally {
    try {
      booted.php.exit();
    } catch {}
    booted.releaseSiteLock?.();
  }
}

/**
 * Boots a CMS headlessly, crawls and rewrites it to static files, and publishes via the selected target.
 */
export async function publishStatic({
  adapter,
  outputDir = './dist',
  target = 'local',
  baseUrl = null,
  clean = false,
  maxPages = 500,
  exclude = [],
  seeds = [],
  writeManifest = true,
  space = null,
  team = null,
  access = null,
  branch = null,
  message = null,
  dryRun = false,
  token = null,
  apiUrl = null,
  profile = null,
  claimToken = null,
  execFile = null,
  url = 'http://127.0.0.1:8790',
  blueprintSource = null,
  version = null,
  phpVersion = null,
  site = null,
  reset = false,
  remoteMount = null,
  remoteBranch = null,
  remoteOptions = {},
  mountsBeforeInstall = [],
  mounts = [],
  autoMount = null,
  verbosity = 'normal',
  quiet = false,
  log = (msg) => console.log(msg),
}) {
  const publisher = await resolvePublisherOrThrow(target);

  const booted = await bootSite({
    adapter,
    version,
    phpVersion,
    url,
    site,
    reset,
    remoteMount,
    remoteBranch,
    remoteOptions,
    mountsBeforeInstall,
    mounts,
    autoMount,
    blueprintSource,
    verbosity,
    quiet,
    log,
  });

  try {
    const serialized = createRequestQueue();
    const staticCacheDir = adapter.serveStatic ? getCacheDir(adapter.name) : null;
    const dispatch = createSiteDispatcher({
      adapter,
      handler: booted.handler,
      bundle: booted.bundle,
      staticCacheDir,
      serialized,
    });

    const { exportStaticSite } = await loadStaticModule();
    const exported = await exportStaticSite({
      dispatch,
      adapter,
      version: booted.bundle?.version ?? booted.effectiveVersion,
      phpVersion: booted.effectivePhp,
      siteUrl: url,
      baseUrl,
      seeds,
      exclude,
      maxPages,
      php: booted.php,
      documentRoot: DOCUMENT_ROOT,
      log: booted.statusLog,
    });

    const published = await publisher.publish({
      files: exported.files,
      manifest: exported.manifest,
      options: {
        outputDir,
        clean,
        writeManifest,
        space,
        team,
        access,
        branch,
        message,
        dryRun,
        token,
        apiUrl,
        profile,
        claimToken,
        execFile,
      },
      log: booted.statusLog,
    });

    return {
      target: published.target,
      outputDir: published.outputDir ?? null,
      url: published.url ?? null,
      ...(published.versionUrl !== undefined ? { versionUrl: published.versionUrl } : {}),
      ...(published.versionId !== undefined ? { versionId: published.versionId } : {}),
      ...(published.spaceId !== undefined ? { spaceId: published.spaceId } : {}),
      ...(published.dryRun !== undefined ? { dryRun: published.dryRun } : {}),
      filesWritten: published.filesWritten,
      filesDeleted: published.filesDeleted ?? 0,
      bytes: published.bytes,
      pages: exported.manifest.stats.pages,
      assets: exported.manifest.stats.assets,
      durationMs: exported.manifest.stats.durationMs,
      warnings: exported.manifest.stats.warnings,
      errors: exported.manifest.stats.errors,
      diff: published.diff ?? null,
      manifest: exported.manifest,
      version: booted.bundle?.version ?? booted.effectiveVersion,
      phpVersion: booted.effectivePhp,
      mounts: booted.mounts,
    };
  } finally {
    try {
      booted.php.exit();
    } catch {}
    booted.releaseSiteLock?.();
  }
}

/**
 * Synchronizes a local CMS site directory with a remote state bucket (push, pull, or status).
 */
export async function syncRemoteSite({
  adapter,
  remoteMount,
  remoteBranch = null,
  remoteOptions = {},
  site = null,
  direction = 'push',
  force = false,
  dryRun = false,
  message = null,
  verbosity = 'normal',
  quiet = false,
  log = () => {},
} = {}) {
  if (!remoteMount) {
    throw new PlaygroundError('A --remote-mount location is required for remote sync.', {
      code: 'missing_option',
      exitCode: EXIT_CODES.VALIDATION,
      suggestions: ['Pass --remote-mount=<provider://target[#branch]> (e.g. file:///path/to/bucket#main).'],
    });
  }

  const effectiveVerbosity = quiet ? 'quiet' : verbosity;
  const statusLog = effectiveVerbosity === 'quiet' ? () => {} : log;

  const siteDir = site ? resolve(site) : null;
  if (!siteDir) {
    throw new PlaygroundError(`Remote sync (${direction}) requires --site=<dir>.`, {
      code: 'missing_option',
      exitCode: EXIT_CODES.VALIDATION,
      suggestions: ['Pass --site=<dir> pointing to the local CMS site directory to sync.'],
    });
  }

  if (direction === 'pull') {
    if (!dryRun) mkdirSync(siteDir, { recursive: true });
  } else if (!existsSync(siteDir)) {
    throw new PlaygroundError(`Site directory does not exist: ${siteDir}`, {
      code: 'site_not_found',
      exitCode: EXIT_CODES.NOT_FOUND,
      suggestions: ['Verify the --site directory path or run a pull first to populate it.'],
    });
  }

  const lock = !dryRun && direction !== 'status' ? acquireSiteLock(siteDir, adapter?.name) : null;
  try {
    const session = createRemoteSyncSession({
      remoteMount,
      branch: remoteBranch ?? undefined,
      adapter,
      siteDir,
      providerOptions: remoteOptions,
      log: statusLog,
    });

    if (direction === 'status') {
      const { dirty, diff } = session.getDiff();
      return {
        ...session.getStatus(),
        status: 'status',
        dirty,
        diff,
      };
    }

    const result = await session.sync({ direction, force, dryRun, message });
    return { ...result, location: session.location };
  } finally {
    lock?.release();
  }
}

/**
 * Runs a CMS's native CLI (e.g. cli/joomla.php) inside PHP-WASM.
 */
export async function runCmsCli({
  adapter,
  args = [],
  site = null,
  reset = false,
  version = null,
  phpVersion = null,
  mountsBeforeInstall = [],
  mounts = [],
  autoMount = null,
  blueprintSource = null,
  verbosity = 'normal',
  quiet = false,
  log = () => {},
}) {
  if (!adapter?.cliEntrypoint) {
    throw new PlaygroundError(
      `${adapter?.label ?? 'This CMS'} adapter does not define a CLI entrypoint`,
      {
        code: 'unsupported_operation',
        exitCode: EXIT_CODES.VALIDATION,
        suggestions: ['Use `run-blueprint` with a `runPHP` step instead.'],
      }
    );
  }

  let tempSiteDir = null;
  let hostSiteDir = site ? resolve(site) : null;
  let releaseSiteLock = null;

  try {
    if (!hostSiteDir) {
      // @php-wasm cannot call php.cli() after php.run() on the same WASM instance.
      // Stage bundle unpack + configure into a temp directory via bootSite(),
      // then run php.cli() on a fresh PHP instance mounted to that directory.
      tempSiteDir = mkdtempSync(join(tmpdir(), 'cms-playground-cli-'));
      hostSiteDir = tempSiteDir;
    }

    const booted = await bootSite({
      adapter,
      version,
      phpVersion,
      site,
      reset,
      stageDir: site ? null : hostSiteDir,
      mountsBeforeInstall,
      mounts: [],
      autoMount,
      blueprintSource,
      verbosity,
      quiet,
      log,
    });
    releaseSiteLock = booted.releaseSiteLock;

    const effectivePhp = booted.effectivePhp;
    const allMounts = [
      ...mountsBeforeInstall,
      ...(booted.detectedAutoMount?.mounts ?? []),
      ...mounts,
    ];

    try {
      booted.php.exit();
    } catch {}

    const php = await bootPhp({ phpVersion: effectivePhp, extensions: adapter.phpExtensions });

    try {
      const { createNodeFsMountHandler } = await loadPhpWasm();
      await php.mount(DOCUMENT_ROOT, createNodeFsMountHandler(hostSiteDir));
      php.chdir(DOCUMENT_ROOT);

      if (allMounts.length > 0) {
        await mountDirectories(php, allMounts);
      }

      const response = await php.cli(['php', `${DOCUMENT_ROOT}/${adapter.cliEntrypoint}`, ...args]);
      const stdout = await response.stdoutText;
      const stderr = await response.stderrText;

      return {
        exitCode: await response.exitCode,
        stdout,
        stderr,
        version: booted.bundle?.version ?? booted.effectiveVersion,
        phpVersion: effectivePhp,
      };
    } finally {
      try {
        php.exit();
      } catch {}
    }
  } finally {
    releaseSiteLock?.();
    if (tempSiteDir) {
      rmSync(tempSiteDir, { recursive: true, force: true });
    }
  }
}
