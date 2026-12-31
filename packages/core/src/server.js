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
import { removeDirForce } from './files.js';
import { createOverlayFsMountHandler } from './overlay-fs.js';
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
  mountSiteDirectory,
  packZip,
  randomPassword,
  runPhpCode,
} from './runtime.js';
import { createRemoteSyncSession } from './remote/index.js';
import { configureSite, installSiteFiles, restoreRemoteSite } from './site-setup.js';
import { normalizePublishOptions, publishSite, resolvePublisherOrThrow } from './static/publish.js';
import { createWorkerPool, resolveWorkerCount } from './worker-pool.js';

const DEFAULT_URL = 'http://127.0.0.1:8790';
const SITE_LOCK_FILE = '.cms-playground.lock';
const SYNC_ERROR_STATUS = {
  remote_sync_busy: 409,
  remote_conflict: 409,
  invalid_sync_direction: 400,
  invalid_sync_request: 400,
};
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

function resolveHttpRoot(publicDir) {
  if (publicDir == null) return DOCUMENT_ROOT;
  if (typeof publicDir !== 'string' || /[\\\0]/.test(publicDir) ||
      publicDir.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new PlaygroundError('Adapter publicDir must be a relative directory inside the application.', {
      code: 'invalid_path',
      exitCode: EXIT_CODES.VALIDATION,
    });
  }
  return `${DOCUMENT_ROOT}/${publicDir}`;
}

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
  url = DEFAULT_URL,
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
  const httpRoot = resolveHttpRoot(adapter.publicDir);
  await adapter.validateVersion?.(effectiveVersion);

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
        `Could not detect a ${adapter.label} project, extension, plugin or theme in ${targetDir}`,
        {
          code: 'auto_mount_not_found',
          exitCode: EXIT_CODES.NOT_FOUND,
          suggestions: [
            'Pass --cwd=<project-dir> or --auto-mount=<dir> pointing to a supported project directory.',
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
  let rootHostDir = absSite ?? stageDir ?? null;
  let rootMountHandler = null;
  let refreshMounts = null;

  const dispose = ({ keepRemoteSite = false } = {}) => {
    try {
      php?.exit();
    } catch {}
    siteLock?.release();
    for (const dir of [upperDir, stagingDir, ephemeralRootDir]) {
      removeDirForce(dir);
    }
    if (!keepRemoteSite) {
      removeDirForce(remoteTempDir);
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
    const resolvePreparedHint = (hintVersion) =>
      Promise.resolve(adapter.resolvePreparedHint({ version: hintVersion, cacheDir: cacheDirForPrepared })).catch(() => null);
    const preparedHint = canUsePreparedCache ? await resolvePreparedHint(effectiveVersion) : null;

    const preparedHit = preparedHint
      ? findPreparedSite({
          cacheDir: cacheDirForPrepared,
          cms: adapter.name,
          version: preparedHint.version,
          phpVersion: String(effectivePhp),
          fingerprint: preparedHint.fingerprint,
        })
      : null;

    const [{ SiteRequestHandler, createNodeFsMountHandler }, bootedPhp, preloadedPack] = await Promise.all([
      loadPhpWasm(),
      bootPhp({ phpVersion: String(effectivePhp), extensions: adapter.phpExtensions }),
      preparedHit ? loadHotPackAsync(preparedHit.preparedDir) : Promise.resolve(null),
    ]);
    php = bootedPhp;

    const setup = { php, adapter, version: effectiveVersion, log: statusLog, debugLog, mountsBeforeInstall };
    let bundle = null;
    let info = {};

    const ensureEphemeralRootMounted = async () => {
      if (!absSite && !stageDir && (sharedRoot || (allowCli && adapter.cliEntrypoint))) {
        ephemeralRootDir = mkdtempSync(join(tmpdir(), `cms-pg-site-${adapter.name}-`));
        rootHostDir = ephemeralRootDir;
        refreshMounts = await mountSiteDirectory(php, ephemeralRootDir);
      }
    };

    const createHandler = (absoluteUrl) =>
      new SiteRequestHandler({
        php,
        documentRoot: httpRoot,
        absoluteUrl,
        cookieStore: false,
        getFileNotFoundAction: (relativePath) => adapter.getFileNotFoundAction(relativePath),
      });

    const requestWarmupPage = () =>
      createHandler(DEFAULT_URL).request({
        url: adapter.warmupPath ?? '/',
        method: 'GET',
        headers: { host: new URL(DEFAULT_URL).host },
      });

    const mountPreparedSite = async (prepared, hotPack) => {
      preparedDirUsed = prepared.preparedDir;
      upperDir = mkdtempSync(join(tmpdir(), `cms-pg-cow-${adapter.name}-`));
      rootMountHandler = createOverlayFsMountHandler(prepared.preparedDir, upperDir, {
        preloadedPack: hotPack,
        sharedUpper: sharedRoot,
      });
      await php.mount(DOCUMENT_ROOT, rootMountHandler);
      php.chdir(DOCUMENT_ROOT);
      const preparedCredentials = prepared.meta.credentials ?? null;
      const preparedPassword = preparedCredentials?.password ?? password;
      const updated = await adapter.reconfigurePrepared({
        php,
        documentRoot: DOCUMENT_ROOT,
        url,
        preparedUrl: prepared.meta.preparedUrl ?? DEFAULT_URL,
        password: preparedPassword,
        preparedCredentials,
        bundle,
        log: statusLog,
      });
      return {
        version: updated?.version,
        username: updated?.username ?? preparedCredentials?.username,
        password: updated?.password ?? preparedPassword,
      };
    };

    if (preparedHit) {
      debugLog(`Mounting prepared ${adapter.label} ${preparedHit.meta.version} via CoW overlay...`);
      bundle = { version: preparedHit.meta.version, ...preparedHit.meta.bundleMeta };
      statusLog(`Configuring ${adapter.label}...`);
      info = await mountPreparedSite(preparedHit, preloadedPack);
    } else if (canUsePreparedCache) {
      bundle = await adapter.resolveBundle({ version: effectiveVersion, cacheDir: cacheDirForPrepared, log: statusLog });
      const freshHint = await resolvePreparedHint(bundle.version ?? effectiveVersion);

      if (freshHint?.fingerprint) {
        stagingDir = createPreparedStagingDir(cacheDirForPrepared);
        const unmountStaging = await php.mount(DOCUMENT_ROOT, createNodeFsMountHandler(stagingDir));

        await installSiteFiles(setup, { bundle });
        const preparedInfo = await configureSite(setup, { url: DEFAULT_URL, password, bundle });

        // Pre-warm compiled CMS caches (DI containers, Twig/Fluid templates, autoloader maps) once.
        try {
          await requestWarmupPage();
        } catch {
          // Best-effort warmup; never fail prepared-site build.
        }

        php.chdir('/');
        await unmountStaging();

        const committed = commitPreparedSite({
          stagingDir,
          cacheDir: cacheDirForPrepared,
          cms: adapter.name,
          version: freshHint.version,
          phpVersion: String(effectivePhp),
          fingerprint: freshHint.fingerprint,
          bundleMeta: freshHint.bundleMeta ?? {},
          preparedUrl: DEFAULT_URL,
          credentials: {
            username: preparedInfo.username ?? 'admin',
            password: preparedInfo.password ?? password,
          },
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
          await requestWarmupPage();
          php.chdir('/');
          await unmountRec();
          writeHotPack(committed.preparedDir, recorder);
        } catch {
          // Best-effort hot-pack generation.
          try {
            php.chdir('/');
          } catch {}
        } finally {
          removeDirForce(recordUpperDir);
        }

        info = await mountPreparedSite(committed, await loadHotPackAsync(committed.preparedDir));
      } else {
        await ensureEphemeralRootMounted();
        await installSiteFiles(setup, { bundle });
        info = await configureSite(setup, { url, password, bundle });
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

      refreshMounts = await mountSiteDirectory(php, remoteWorkDir);

      const restored = await restoreRemoteSite(setup, remoteSession, remoteWorkDir);
      bundle = restored.bundle;
      info = await configureSite(setup, { url, password, ...restored, remote: true });
      remoteSession.setPhp(php, DOCUMENT_ROOT, info.remoteStatePaths);
    } else {
      if (absSite && !reset) {
        statusLog(`Mounting local site ${absSite}...`);
        refreshMounts = await mountSiteDirectory(php, absSite);
      } else {
        const mountHostDir = absSite ?? stageDir;
        if (mountHostDir) {
          refreshMounts = await mountSiteDirectory(php, mountHostDir);
        } else {
          await ensureEphemeralRootMounted();
        }

        bundle = await installSiteFiles(setup);
      }
      info = await configureSite(setup, { url, password, site: reset ? null : absSite, bundle });
    }

    const siteVersion = info.version ?? bundle?.version ?? effectiveVersion;
    if (absSite && reset) {
      writeFileSync(
        join(absSite, SITE_MARKER_FILE),
        JSON.stringify(
          {
            cms: adapter.name,
            version: siteVersion,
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

    const handler = createHandler(url);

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
      version: siteVersion,
      username: adapter.adminPath === null ? null : info.username ?? 'admin',
      password: adapter.adminPath === null ? null : info.password ?? password,
      loadedBlueprint,
      mounts: allMounts,
      rootHostDir,
      rootMountHandler,
      refreshMounts,
      preparedDir: preparedDirUsed,
      upperDir,
      remoteSession,
      phpVersion: String(effectivePhp),
      statusLog,
      debugLog,
      dispose,
    };
  } catch (error) {
    dispose();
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
  const candidates = [port];
  if (autoPortFallback && port !== 0) {
    for (let nextPort = port + 1; nextPort <= Math.min(port + 20, 65535); nextPort++) {
      candidates.push(nextPort);
    }
    candidates.push(0);
  }

  let portInUseError;
  for (const candidate of candidates) {
    try {
      await listenOnce(server, candidate, host);
    } catch (error) {
      if (error?.code !== 'EADDRINUSE') {
        throw error;
      }
      portInUseError = error;
      continue;
    }

    const boundPort = server.address()?.port ?? candidate;
    if (candidate !== port && !quiet) {
      log(`Port ${port} is in use; using port ${boundPort} instead.`);
    }
    return boundPort;
  }

  const cmsFlag = adapter?.name ? `--${adapter.name}` : '--joomla';
  throw new PlaygroundError(`Port ${port} on ${host} is already in use`, {
    code: 'port_in_use',
    exitCode: EXIT_CODES.CONFLICT,
    retryable: false,
    recovery: `cms-playground start ${cmsFlag} --port=0`,
    suggestions: ['Pass --port=0 to bind an ephemeral free port, or choose another --port.'],
    cause: portInUseError,
  });
}

function assertCliEntrypoint(adapter) {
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
}

/**
 * Runs the CMS's native CLI on a fresh PHP instance over an already prepared document root.
 */
async function execCmsCli({ adapter, phpVersion, rootMountHandler, mounts, args }) {
  const php = await bootPhp({ phpVersion, extensions: adapter.phpExtensions });
  try {
    await php.mount(DOCUMENT_ROOT, rootMountHandler);
    php.chdir(DOCUMENT_ROOT);

    if (mounts.length > 0) {
      await mountDirectories(php, mounts);
    }

    const response = await php.cli(['php', `${DOCUMENT_ROOT}/${adapter.cliEntrypoint}`, ...args.map(String)]);
    const stdout = await response.stdoutText;
    const stderr = await response.stderrText;
    return { exitCode: await response.exitCode, stdout, stderr };
  } finally {
    try {
      php.exit();
    } catch {}
  }
}

async function readRequestBody(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function sendText(response, status, text) {
  response.statusCode = status;
  response.setHeader('content-type', 'text/plain; charset=utf-8');
  response.end(text);
}

function sendJson(response, status, payload) {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(payload));
}

function sendMethodNotAllowed(response, allow) {
  response.statusCode = 405;
  response.setHeader('allow', allow);
  response.end('Method Not Allowed');
}

function parseSyncRequest(rawBody) {
  const invalidRequest = (message) =>
    new PlaygroundError(message, { code: 'invalid_sync_request', exitCode: EXIT_CODES.VALIDATION });

  let body;
  try {
    body = JSON.parse(rawBody || '{}');
  } catch {
    throw invalidRequest('Invalid JSON request body');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw invalidRequest('The request body must be a JSON object');
  }

  // Only an absent field takes its default. A null flag is an error, because a null dryRun must not push.
  const { direction = 'push', force = false, dryRun = false, message = null } = body;
  for (const [name, value] of Object.entries({ force, dryRun })) {
    if (typeof value !== 'boolean') {
      throw invalidRequest(`"${name}" must be true or false`);
    }
  }
  return { direction, force, dryRun, message };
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
      suggestions: [adapter?.adminPath === null
        ? 'Start without --login. This application has no built-in admin account.'
        : 'Start without --login and sign in manually with the printed Admin URL and credentials.'],
    });
  }
  const publishConfig = publishStaticOptions ? normalizePublishOptions(publishStaticOptions) : null;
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

  const { php, handler, bundle, version: siteVersion, phpVersion: sitePhp, username, password, loadedBlueprint, statusLog } =
    booted;

  let workerPool = null;
  try {
    const serialized = createRequestQueue();
    if (workerCount > 1) {
      workerPool = await createWorkerPool({
        count: workerCount,
        adapter,
        url: boundUrl,
        workerConfig: {
          phpVersion: sitePhp,
          extensions: adapter.phpExtensions ?? [],
          documentRoot: DOCUMENT_ROOT,
          httpRoot: handler.documentRoot,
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

    const assertOpen = () => {
      if (isClosing) {
        throw new PlaygroundError('Playground instance is shutting down', {
          code: 'instance_closed',
          exitCode: EXIT_CODES.CONFLICT,
        });
      }
    };

    const triggerSync = booted.remoteSession
      ? async ({ direction = 'push', force = false, dryRun = false, message = null } = {}) => {
          assertOpen();
          return await runExclusive(() =>
            booted.remoteSession.sync({ direction, force, dryRun, message })
          );
        }
      : null;

    const triggerPublish = async (overrides = {}) => {
      if (publishInProgress) {
        throw new Error('Publish already in progress');
      }

      publishInProgress = true;
      try {
        const config = normalizePublishOptions({
          ...publishConfig,
          ...overrides,
          target: overrides?.target ?? publishConfig?.target,
        });
        const { manifest, bytes, ...summary } = await publishSite({
          booted,
          adapter,
          dispatch,
          siteUrl: boundUrl,
          publisher: config.target === publishConfig?.target ? publisher : null,
          config,
        });
        lastPublish = { ok: true, ...summary, totalBytes: bytes, generatedAt: manifest.generatedAt };
        return { ...lastPublish, manifest };
      } finally {
        publishInProgress = false;
      }
    };

    const canAutoLogin = autoLogin && Boolean(password) && password !== '(unchanged)';
    const handleLogin = async (request, response, started) => {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return sendMethodNotAllowed(response, 'GET, HEAD');
      }

      if (!canAutoLogin) {
        return sendText(
          response,
          400,
          'Auto-login is unavailable for unmanaged --site directories without generated credentials.\n'
        );
      }

      const loginRes = await adapter.autoLogin({
        dispatch,
        url: boundUrl,
        username,
        password,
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
    };

    const handleSync = async (request, response, started) => {
      if (request.method === 'GET') {
        const { dirty, diff } = booted.remoteSession.getDiff();
        return sendJson(response, 200, { enabled: true, ...booted.remoteSession.getStatus(), dirty, diff });
      }

      if (request.method !== 'POST') {
        return sendMethodNotAllowed(response, 'GET, POST');
      }

      const rawBody = (await readRequestBody(request)).toString('utf8').trim();
      let result;
      try {
        result = await triggerSync(parseSyncRequest(rawBody));
      } catch (syncError) {
        const status = SYNC_ERROR_STATUS[syncError?.code];
        if (!status) {
          throw syncError;
        }
        return sendJson(response, status, { ok: false, code: syncError.code, error: syncError.message });
      }

      sendJson(response, 200, result);
      statusLog(`POST /__sync 200 ${Math.round(performance.now() - started)} ms (${result.status ?? 'ok'})`);
    };

    const handlePublish = async (request, response, started) => {
      if (request.method === 'GET') {
        return sendJson(response, 200, {
          enabled: true,
          target: publishConfig.target,
          outputDir: resolve(publishConfig.outputDir),
          baseUrl: publishConfig.baseUrl,
          inProgress: publishInProgress,
          lastPublish,
        });
      }

      if (request.method !== 'POST') {
        return sendMethodNotAllowed(response, 'GET, POST');
      }

      if (publishInProgress) {
        return sendJson(response, 409, { ok: false, error: 'Publish already in progress' });
      }

      await triggerPublish();
      sendJson(response, 200, lastPublish);
      statusLog(`POST /__publish 200 ${Math.round(performance.now() - started)} ms (${lastPublish.filesWritten} files)`);
    };

    const controlRoutes = {
      ...(autoLogin && { '/__login': handleLogin }),
      ...(booted.remoteSession && { '/__sync': handleSync }),
      ...(publishConfig && { '/__publish': handlePublish }),
    };

    handleRequest = async (request, response) => {
      if (isClosing) {
        return sendText(response, 503, 'Server is shutting down.\n');
      }

      const started = performance.now();

      try {
        const { pathname } = new URL(request.url, boundUrl);
        const handleControl = controlRoutes[pathname.replace(/\/$/, '')];

        if (handleControl) {
          await handleControl(request, response, started);
          return;
        }

        const headers = Object.fromEntries(
          Object.entries(request.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : value])
        );
        const body = await readRequestBody(request);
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
      assertCliEntrypoint(adapter);
      assertOpen();

      return await runExclusive(async () => {
        assertOpen();

        const { createNodeFsMountHandler } = await loadPhpWasm();
        try {
          const output = await execCmsCli({
            adapter,
            phpVersion: sitePhp,
            rootMountHandler: booted.rootMountHandler ?? createNodeFsMountHandler(booted.rootHostDir),
            mounts: booted.mounts,
            args,
          });
          return { ...output, version: siteVersion, phpVersion: sitePhp };
        } finally {
          if (booted.refreshMounts) {
            workerPool?.invalidateMounts();
            await booted.refreshMounts(booted.mounts);
          }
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
        booted.dispose({ keepRemoteSite });
      }
    }

    const landingPage = loadedBlueprint?.blueprint?.landingPage ?? adapter.adminPath ?? '/';

    return {
      url: boundUrl,
      port: boundPort,
      adminUrl: adapter.adminPath === null ? null : `${boundUrl}${adapter.adminPath ?? '/'}`,
      landingUrl: `${boundUrl}${landingPage}`,
      loginUrl: canAutoLogin ? `${boundUrl}/__login` : null,
      publishUrl: publishConfig ? `${boundUrl}/__publish` : null,
      publishOutputDir: publishConfig ? resolve(publishConfig.outputDir) : null,
      syncUrl: booted.remoteSession ? `${boundUrl}/__sync` : null,
      remoteMount: booted.remoteSession ? booted.remoteSession.getStatus() : null,
      triggerSync,
      username,
      password,
      version: siteVersion,
      phpVersion: sitePhp,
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
    booted.dispose();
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
      version: booted.version,
      phpVersion: booted.phpVersion,
      stepsRun: booted.loadedBlueprint?.blueprint?.steps?.length ?? 0,
      mounts: booted.mounts,
    };
  } finally {
    booted.dispose();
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
      version: booted.version,
      phpVersion: booted.phpVersion,
      mounts: booted.mounts,
    };
  } finally {
    booted.dispose();
  }
}

/**
 * Boots a CMS headlessly, crawls and rewrites it to static files, and publishes via the selected target.
 */
export async function publishStatic({
  adapter,
  url = DEFAULT_URL,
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
  ...publishOptions
}) {
  const config = normalizePublishOptions(publishOptions);
  const publisher = await resolvePublisherOrThrow(config.target);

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

    const result = await publishSite({ booted, adapter, dispatch, siteUrl: url, publisher, config });
    return {
      ...result,
      version: booted.version,
      phpVersion: booted.phpVersion,
      mounts: booted.mounts,
    };
  } finally {
    booted.dispose();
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
  assertCliEntrypoint(adapter);

  let tempSiteDir = null;
  let booted = null;

  try {
    if (!site) {
      // @php-wasm cannot call php.cli() after php.run() on the same WASM instance.
      // Stage bundle unpack + configure into a temp directory via bootSite(),
      // then run php.cli() on a fresh PHP instance mounted to that directory.
      tempSiteDir = mkdtempSync(join(tmpdir(), 'cms-playground-cli-'));
    }

    booted = await bootSite({
      adapter,
      version,
      phpVersion,
      site,
      reset,
      stageDir: tempSiteDir,
      mountsBeforeInstall,
      autoMount,
      blueprintSource,
      verbosity,
      quiet,
      log,
    });

    try {
      booted.php.exit();
    } catch {}

    const { createNodeFsMountHandler } = await loadPhpWasm();
    const output = await execCmsCli({
      adapter,
      phpVersion: booted.phpVersion,
      rootMountHandler: createNodeFsMountHandler(booted.rootHostDir),
      mounts: [...booted.mounts, ...mounts],
      args,
    });
    return { ...output, version: booted.version, phpVersion: booted.phpVersion };
  } finally {
    booted?.dispose();
    if (tempSiteDir) {
      rmSync(tempSiteDir, { recursive: true, force: true });
    }
  }
}
