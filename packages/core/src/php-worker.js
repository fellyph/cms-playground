// Worker thread entrypoint for parallel PHP-WASM HTTP request handling.

import { parentPort, workerData } from 'node:worker_threads';
import { createOverlayFsMountHandler } from './overlay-fs.js';
import { loadHotPackAsync } from './prepared-cache.js';
import { DOCUMENT_ROOT, bootPhp, loadPhpWasm, mountDirectories, mountSiteDirectory } from './runtime.js';

const {
  phpVersion,
  extensions = [],
  documentRoot = DOCUMENT_ROOT,
  httpRoot = documentRoot,
  url,
  rootMode,
  preparedDir = null,
  upperDir = null,
  rootHostDir = null,
  mounts = [],
} = workerData;

let php = null;
let handler = null;
let refreshMounts = null;
let mountRevision = 0;
let currentFileNotFoundAction = { type: '404' };

async function init() {
  const [{ SiteRequestHandler }, bootedPhp, preloadedPack] = await Promise.all([
    loadPhpWasm(),
    bootPhp({ phpVersion: String(phpVersion), extensions }),
    rootMode === 'overlay' && preparedDir ? loadHotPackAsync(preparedDir) : Promise.resolve(null),
  ]);

  php = bootedPhp;

  if (rootMode === 'overlay' && preparedDir && upperDir) {
    await php.mount(
      documentRoot,
      createOverlayFsMountHandler(preparedDir, upperDir, { preloadedPack, sharedUpper: true })
    );
  } else if (rootHostDir) {
    refreshMounts = await mountSiteDirectory(php, rootHostDir, documentRoot);
  } else {
    throw new Error('PHP worker requires either overlay (preparedDir + upperDir) or rootHostDir');
  }

  php.chdir(documentRoot);

  if (mounts.length > 0) {
    await mountDirectories(php, mounts);
  }

  handler = new SiteRequestHandler({
    php,
    documentRoot: httpRoot,
    absoluteUrl: url,
    cookieStore: false,
    getFileNotFoundAction: () => currentFileNotFoundAction,
  });

  parentPort.postMessage({ type: 'ready' });
}

parentPort.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') {
    return;
  }

  if (msg.type === 'close') {
    try {
      php?.exit();
    } catch {}
    process.exit(0);
  }

  if (msg.type !== 'request') {
    return;
  }

  const { id, url: reqUrl, method, headers, body, fileNotFoundAction } = msg;

  try {
    if (refreshMounts && msg.mountRevision !== mountRevision) {
      await refreshMounts(mounts);
      mountRevision = msg.mountRevision;
    }
    currentFileNotFoundAction = fileNotFoundAction ?? { type: '404' };
    const phpResponse = await handler.request({
      url: reqUrl,
      method,
      headers,
      body: body && body.byteLength ? new Uint8Array(body) : undefined,
    });

    // Copy into a standalone ArrayBuffer so we can zero-copy transfer it back to the main thread.
    const bytes =
      phpResponse.bytes instanceof Uint8Array
        ? new Uint8Array(phpResponse.bytes)
        : new Uint8Array(phpResponse.bytes ?? []);

    parentPort.postMessage(
      {
        type: 'response',
        id,
        status: phpResponse.httpStatusCode,
        headers: phpResponse.headers,
        body: bytes,
      },
      [bytes.buffer]
    );
  } catch (error) {
    parentPort.postMessage({
      type: 'response',
      id,
      error: error?.stack ?? String(error),
    });
  }
});

init().catch((error) => {
  parentPort.postMessage({
    type: 'init_error',
    error: error?.stack ?? String(error),
  });
  process.exit(1);
});
