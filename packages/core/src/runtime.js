// Shared PHP-WASM Node runtime helpers.

import { randomBytes, randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';
import { enableCompileCache } from 'node:module';
import { join, resolve } from 'node:path';
import { resolveCacheRoot } from './cache.js';
import { EXIT_CODES, PlaygroundError } from './errors.js';

export const DOCUMENT_ROOT = '/var/www/html';

let phpWasmPromise = null;
let processIds = null;

// PHP-WASM decodes both the original and the rewritten URL. Check the fully
// decoded path before it joins that path to a restricted HTTP root.
function isPublicRequest(php, root, url) {
  try {
    const original = decodeURIComponent(new URL(url, 'http://localhost').pathname);
    const path = decodeURIComponent(original.split(/[?#]/, 1)[0]);
    if (/[\\\x00-\x1f]/.test(path) || path.split('/').some((part) => part.startsWith('.') && part !== '.well-known')) {
      return false;
    }
    let file = root + path;
    if (!php.fileExists(file)) return true;
    if (php.isDir(file)) {
      const index = ['index.php', 'index.html'].find((name) => php.isFile(`${file}/${name}`));
      if (index) file += `/${index}`;
    }
    const target = php.realpath(file);
    // NODEFS can return Windows symlink targets with backslashes that the
    // virtual filesystem treats as literal characters instead of separators.
    if (target.includes('\\')) return false;
    return target === root || target.startsWith(root + '/');
  } catch {
    return false;
  }
}

export function loadPhpWasm() {
  if (!phpWasmPromise) {
    try {
      enableCompileCache?.(join(resolveCacheRoot(), '.v8-compile-cache'));
    } catch {
      // Best-effort V8 bytecode cache for @php-wasm (~1 MB JS).
    }
    phpWasmPromise = Promise.all([
      import('@php-wasm/universal'),
      import('@php-wasm/node'),
    ]).then(([universal, node]) => {
      processIds = new universal.ProcessIdAllocator();
      return {
        PHP: universal.PHP,
        PHPRequestHandler: universal.PHPRequestHandler,
        SiteRequestHandler: class extends universal.PHPRequestHandler {
          async requestStreamed(request) {
            if (this.documentRoot !== DOCUMENT_ROOT &&
                !isPublicRequest(await this.getPrimaryPhp(), this.documentRoot, request.url)) {
              return universal.StreamedPHPResponse.forHttpCode(404);
            }
            return super.requestStreamed(request);
          }
        },
        createNodeFsMountHandler: node.createNodeFsMountHandler,
        loadNodeRuntime: node.loadNodeRuntime,
      };
    });
  }
  return phpWasmPromise;
}

/**
 * Serializes async tasks so a single PHP-WASM instance never handles overlapping requests.
 */
export function createRequestQueue() {
  let queue = Promise.resolve();

  return (task) => {
    const run = queue.then(task, task);
    queue = run.catch(() => {});

    return run;
  };
}

/**
 * Generates a readable random password for ephemeral playground sessions.
 */
export function randomPassword(length = 12) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';

  for (let i = 0; i < length; i++) {
    out += alphabet[randomInt(alphabet.length)];
  }

  return out;
}

/**
 * Boots a @php-wasm/node PHP instance and releases its claimed process ID on exit or failure.
 */
export async function bootPhp({ phpVersion = '8.4', extensions = [] } = {}) {
  const { PHP, loadNodeRuntime } = await loadPhpWasm();
  const processId = processIds.claim();
  let released = false;
  const releaseProcessId = () => {
    if (!released) {
      released = true;
      processIds.release(processId);
    }
  };

  let runtime;
  try {
    runtime = await loadNodeRuntime(phpVersion, {
      emscriptenOptions: { processId },
      extensions,
    });
  } catch (error) {
    releaseProcessId();
    throw error;
  }

  let php;
  try {
    php = new PHP(runtime);
    php.mkdir(DOCUMENT_ROOT);
  } catch (error) {
    try {
      php?.exit();
    } catch {}
    releaseProcessId();
    throw error;
  }

  const originalExit = php.exit.bind(php);
  php.exit = (...args) => {
    try {
      return originalExit(...args);
    } finally {
      releaseProcessId();
    }
  };

  return php;
}

/**
 * Runs a PHP snippet (without <?php tag) and throws if PHP exits non-zero.
 */
export async function runPhpCode(php, code) {
  const response = await php.run({ code: `<?php\n${code}` });

  if (response.exitCode !== 0) {
    const details = (response.errors || response.text || `exit code ${response.exitCode}`).trim();
    throw new Error(`PHP error: ${details}`);
  }

  return response;
}

/**
 * Runs a PHP snippet with `data` available as `$data`, so values never have to be escaped into PHP source.
 * Each call has its own input file, which is deleted even when PHP fails, because the data can hold passwords.
 */
export async function runPhpWithData(php, data, code) {
  const tmpPath = `/tmp/data-${process.pid}-${randomBytes(6).toString('hex')}.json`;
  php.writeFile(tmpPath, JSON.stringify(data));

  try {
    return await runPhpCode(
      php,
      `
      $data = json_decode(file_get_contents(${phpSingleQuote(tmpPath)}), true);
      unlink(${phpSingleQuote(tmpPath)});
      ${code}
      `
    );
  } finally {
    if (php.fileExists(tmpPath)) {
      php.unlink(tmpPath);
    }
  }
}

/**
 * Safely encodes a JS string as a PHP single-quoted string literal so `$`
 * characters cannot trigger PHP double-quoted variable interpolation.
 */
export function phpSingleQuote(value) {
  return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/**
 * Unpacks a zip archive (Uint8Array) into a target directory inside PHP's virtual filesystem.
 */
export async function unpackZip(php, zipBytes, targetDir = DOCUMENT_ROOT) {
  const tmpPath = `/tmp/archive-${process.pid}-${randomBytes(6).toString('hex')}.zip`;

  php.mkdir(targetDir);
  php.writeFile(tmpPath, zipBytes);

  try {
    await runPhpCode(
      php,
      `
      $zip = new ZipArchive();
      if ($zip->open(${phpSingleQuote(tmpPath)}) !== true) {
          throw new RuntimeException('Cannot open zip archive');
      }
      for ($i = 0; $i < $zip->numFiles; $i++) {
          $entry = $zip->getNameIndex($i);
          if ($entry === false || strpos($entry, "\\0") !== false) {
              $zip->close();
              throw new RuntimeException('Unsafe zip entry path');
          }
          $normalized = str_replace('\\\\', '/', $entry);
          if (
              ($normalized !== '' && $normalized[0] === '/') ||
              preg_match('/^[a-zA-Z]:/', $normalized) ||
              in_array('..', explode('/', $normalized), true)
          ) {
              $zip->close();
              throw new RuntimeException('Unsafe zip entry path: ' . $entry);
          }
      }
      if (!$zip->extractTo(${phpSingleQuote(targetDir)})) {
          $zip->close();
          throw new RuntimeException('Cannot extract zip archive');
      }
      if (!$zip->close()) {
          throw new RuntimeException('Cannot close zip archive');
      }
      `
    );
  } finally {
    if (php.fileExists(tmpPath)) {
      php.unlink(tmpPath);
    }
  }
}

/**
 * Packs a directory inside PHP's virtual filesystem into a zip archive (Uint8Array).
 */
export async function packZip(php, sourceDir = DOCUMENT_ROOT) {
  const tmpPath = `/tmp/snapshot-${process.pid}-${randomBytes(6).toString('hex')}.zip`;

  try {
    await runPhpCode(
      php,
      `
      $root = rtrim(${phpSingleQuote(sourceDir)}, '/');
      $zip = new ZipArchive();
      if ($zip->open(${phpSingleQuote(tmpPath)}, ZipArchive::CREATE | ZipArchive::OVERWRITE) !== true) {
          throw new RuntimeException('Cannot create snapshot zip archive');
      }
      $it = new RecursiveIteratorIterator(
          new RecursiveDirectoryIterator($root, RecursiveDirectoryIterator::SKIP_DOTS),
          RecursiveIteratorIterator::SELF_FIRST
      );
      foreach ($it as $item) {
          $rel = substr($item->getPathname(), strlen($root) + 1);
          if ($item->isDir()) {
              $zip->addEmptyDir($rel);
          } else {
              $zip->addFile($item->getPathname(), $rel);
          }
      }
      if (!$zip->close()) {
          throw new RuntimeException('Cannot finalize snapshot zip archive');
      }
      `
    );

    return php.readFileAsBuffer(tmpPath);
  } finally {
    if (php.fileExists(tmpPath)) {
      php.unlink(tmpPath);
    }
  }
}

/**
 * Moves all files and subdirectories from srcDir into dstDir inside PHP's virtual filesystem.
 * If srcDir contains a single top-level directory and unwrapSingleDir is true, moves that directory's contents.
 */
export async function moveDirectoryContents(php, srcDir, dstDir = DOCUMENT_ROOT, {
  unwrapSingleDir = false, skipExisting = false, exclude = [],
} = {}) {
  await runPhpCode(
    php,
    `
    $src = rtrim(base64_decode('${Buffer.from(srcDir).toString('base64')}'), '/');
    $dst = rtrim(base64_decode('${Buffer.from(dstDir).toString('base64')}'), '/');
    if (${unwrapSingleDir ? 'true' : 'false'}) {
        $entries = array_values(array_filter(
            scandir($src) ?: [],
            fn ($e) => $e !== '.' && $e !== '..' && $e !== '__MACOSX'
        ));
        if (count($entries) === 1 && is_dir($src . '/' . $entries[0])) {
            $src = $src . '/' . $entries[0];
        }
    }
    @mkdir($dst, 0777, true);
    $exclude = json_decode(${phpSingleQuote(JSON.stringify(exclude))}, true);
    $it = new RecursiveIteratorIterator(
        new RecursiveDirectoryIterator($src, RecursiveDirectoryIterator::SKIP_DOTS),
        RecursiveIteratorIterator::SELF_FIRST
    );
    foreach ($it as $item) {
        $relative = $it->getSubPathName();
        foreach ($exclude as $path) {
            if ($relative === $path || strpos($relative, $path . '/') === 0) {
                continue 2;
            }
        }
        $target = $dst . '/' . $relative;
        if (${skipExisting ? 'true' : 'false'} && file_exists($target)) {
            continue;
        }
        if ($item->isDir()) {
            @mkdir($target, 0777, true);
        } else {
            @mkdir(dirname($target), 0777, true);
            if (!rename($item->getPathname(), $target)) {
                throw new RuntimeException('Could not move bundle file: ' . $target);
            }
        }
    }
    `
  );
}

// Native commands run in a separate interpreter. NODEFS caches directory
// entries even after that interpreter deletes a file (e.g. artisan up).
// Remounting the root drops those entries and detaches its nested mounts.
export async function mountSiteDirectory(php, hostPath, root = DOCUMENT_ROOT) {
  const { createNodeFsMountHandler } = await loadPhpWasm();
  const handler = createNodeFsMountHandler(hostPath);
  let unmount = await php.mount(root, handler);

  return async (mounts) => {
    php.chdir('/');
    await unmount();
    unmount = await php.mount(root, handler);
    php.chdir(root);
    await mountDirectories(php, mounts.filter(({ vfsPath }) => vfsPath.startsWith(root + '/')));
  };
}

/**
 * Mounts host directories into the PHP virtual filesystem.
 * Each mount entry is { hostPath, vfsPath }.
 */
export async function mountDirectories(php, mounts = []) {
  if (mounts.length === 0) {
    return;
  }
  const { createNodeFsMountHandler } = await loadPhpWasm();
  for (const { hostPath, vfsPath } of mounts) {
    const absHost = resolve(hostPath);

    if (!existsSync(absHost)) {
      throw new PlaygroundError(`Mount host directory does not exist: ${absHost}`, {
        code: 'mount_not_found',
        exitCode: EXIT_CODES.NOT_FOUND,
        suggestions: ['Verify the host path passed to --mount or pass --cwd=<project-dir>.'],
      });
    }

    php.mkdir(vfsPath);
    await php.mount(vfsPath, createNodeFsMountHandler(absHost));
  }
}

/**
 * Parses CLI --mount specs of the form "hostPath:vfsPath".
 */
export function parseMountSpec(spec, baseDir = process.cwd()) {
  const idx = typeof spec === 'string' ? spec.lastIndexOf(':') : -1;

  if (idx <= 0 || idx === spec.length - 1) {
    throw new PlaygroundError(
      `Invalid --mount "${spec}". Expected <hostPath>:<vfsPath> (e.g. ./src:/var/www/html/plugins/system/foo)`,
      {
        code: 'invalid_mount',
        exitCode: EXIT_CODES.VALIDATION,
        suggestions: ['Use --mount=<hostPath>:<vfsPath> where <vfsPath> starts with "/".'],
      }
    );
  }

  const hostPart = spec.slice(0, idx);
  const vfsPath = spec.slice(idx + 1);

  // Reject bare Windows drive-letter paths (e.g. "C:/foo" or "C:\foo") that lack a :vfsPath separator.
  if (idx === 1 && /^[a-zA-Z]$/.test(hostPart)) {
    throw new PlaygroundError(
      `Invalid --mount "${spec}". Expected <hostPath>:<vfsPath> (e.g. C:\\src:/var/www/html/plugins/system/foo)`,
      {
        code: 'invalid_mount',
        exitCode: EXIT_CODES.VALIDATION,
        suggestions: ['Use --mount=<hostPath>:<vfsPath> where <vfsPath> starts with "/".'],
      }
    );
  }

  if (!vfsPath.startsWith('/')) {
    throw new PlaygroundError(
      `Invalid --mount "${spec}". VFS path "${vfsPath}" must start with "/"`,
      {
        code: 'invalid_mount',
        exitCode: EXIT_CODES.VALIDATION,
        suggestions: ['Prefix the VFS mount path with "/", e.g. /var/www/html/custom.'],
      }
    );
  }

  return {
    hostPath: resolve(baseDir, hostPart),
    vfsPath,
  };
}

/**
 * Extracts Set-Cookie header values from a normalized or raw response headers object.
 */
export function extractSetCookies(headers = {}) {
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === 'set-cookie') {
      return Array.isArray(value) ? value.map(String) : [String(value)];
    }
  }
  return [];
}

/**
 * Formats Set-Cookie strings into a Cookie request header value.
 */
export function toCookieHeader(setCookies = []) {
  return setCookies
    .map((line) => String(line).split(';', 1)[0].trim())
    .filter(Boolean)
    .join('; ');
}

/**
 * Tells whether a URL has the form that a local run saves in a site's config, such as `http://127.0.0.1:8790`.
 */
export function isLocalSiteUrl(url) {
  return /^http:\/\/(?:127\.0\.0\.1|0\.0\.0\.0|localhost|\[::1\]):\d+\/?$/.test(url);
}

/**
 * `getFileNotFoundAction` for CMSs that route every URL without a matching file through index.php.
 */
export function routeToIndexPhp(relativePath) {
  return relativePath.endsWith('.php')
    ? { type: '404' }
    : { type: 'internal-redirect', uri: '/index.php' };
}

/**
 * Loads a CMS login form and submits it in the same session.
 *
 * @param {object} options
 * @param {(request: object) => Promise<object>} options.dispatch Sends one request to the running site
 * @param {string} options.url Site URL, which provides the Host header
 * @param {string} options.path Path that serves the form and receives it
 * @param {(html: string) => Record<string, string>} options.buildFields Form fields, given the login page HTML
 * @param {string} options.fallbackLocation Where to go when the CMS answers without a redirect
 * @returns {Promise<{ status: number, location: string, cookies: string[] }>}
 */
export async function submitLoginForm({ dispatch, url, path, buildFields, fallbackLocation }) {
  const host = new URL(url).host;
  const form = await dispatch({ url: path, method: 'GET', headers: { host } });
  const formCookies = extractSetCookies(form.headers);
  const fields = new URLSearchParams(buildFields(Buffer.from(form.body ?? []).toString('utf8')));

  const result = await dispatch({
    url: path,
    method: 'POST',
    headers: {
      host,
      'content-type': 'application/x-www-form-urlencoded',
      ...(formCookies.length ? { cookie: toCookieHeader(formCookies) } : {}),
    },
    body: Buffer.from(fields.toString(), 'utf8'),
  });

  return {
    status: 302,
    location: [result.headers?.location].flat()[0] ?? fallbackLocation,
    cookies: [...formCookies, ...extractSetCookies(result.headers)],
  };
}
