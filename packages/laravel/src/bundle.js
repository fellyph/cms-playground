// Build the same dependency tree for all supported PHP versions. No host PHP,
// Composer installation, global plugins or credentials are needed.
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCACertificates } from 'node:tls';
import {
  DOCUMENT_ROOT,
  EXIT_CODES,
  PlaygroundError,
  bootPhp,
  fetchCachedBytes,
  mountDirectories,
  packZip,
  removeDirForce,
  writeFileAtomic,
} from '@cms-playground/core';

// Pin the executable and its published digest from https://getcomposer.org/download/.
const COMPOSER = '2.11.4';
const COMPOSER_SHA256 = '564e8ef1c09f08d3e3244b652e61379ee5153a8ea014debce0490ac9f81ec8de';

export function validateLaravelVersion(version) {
  if (version == null || version === 'latest' || version === 'default') return '13';
  if (/^(12|13)$/.test(String(version))) return String(version);

  throw new PlaygroundError(`Invalid Laravel version "${version}". Choose Laravel 12 or 13.`, {
    code: 'invalid_cms_version',
    exitCode: EXIT_CODES.VALIDATION,
  });
}

async function createProject(major, composer, dir) {
  const { sandboxedSpawnHandlerFactory } = await import('@php-wasm/universal');
  const php = await bootPhp({ phpVersion: '8.3' });
  try {
    await mountDirectories(php, [{ hostPath: dir, vfsPath: DOCUMENT_ROOT }]);
    php.chdir(DOCUMENT_ROOT);
    // Composer probes for shell utilities. Emulate those calls inside the sandbox.
    await php.setSpawnHandler(sandboxedSpawnHandlerFactory());
    php.writeFile('/tmp/composer.phar', composer);
    php.writeFile('/tmp/ca.pem', getCACertificates('default').join('\n'));
    const result = await php.cli([
      'php', '/tmp/composer.phar', 'create-project', 'laravel/laravel', 'project', `^${major}.0`,
      '--no-interaction', '--no-plugins', '--no-scripts', '--no-dev', '--prefer-dist', '--no-progress',
    ], {
      env: { HOME: '/tmp', COMPOSER_HOME: '/tmp/composer', COMPOSER_CAFILE: '/tmp/ca.pem' },
    });
    const [exitCode, stderr, stdout] = await Promise.all([result.exitCode, result.stderrText, result.stdoutText]);
    if (exitCode !== 0) {
      throw new PlaygroundError(`Composer could not create the Laravel project: ${(stderr || stdout).trim().slice(-2000)}`, {
        code: 'composer_failed',
        suggestions: ['Check access to Packagist and GitHub, then retry.'],
      });
    }
  } finally {
    php.exit();
  }
}

async function buildBundle(major, cacheDir, log) {
  const composer = await fetchCachedBytes(
    `https://getcomposer.org/download/${COMPOSER}/composer.phar`,
    join(cacheDir, `composer-${COMPOSER}.phar`),
    { log },
  );
  if (createHash('sha256').update(composer).digest('hex') !== COMPOSER_SHA256) {
    throw new PlaygroundError('Composer checksum mismatch. Clear the Laravel cache and retry.', {
      code: 'checksum_mismatch',
      recovery: 'cms-playground cache clear --laravel',
    });
  }

  log?.(`Creating Laravel ${major} with Composer in PHP-WASM (first run)...`);
  const dir = mkdtempSync(join(tmpdir(), 'cms-laravel-install-'));
  try {
    await createProject(major, composer, dir);
    // php.cli() and php.run() cannot share an interpreter. Cache the clean
    // skeleton before generating a per-site APP_KEY or running migrations.
    const php = await bootPhp();
    try {
      await mountDirectories(php, [{ hostPath: join(dir, 'project'), vfsPath: DOCUMENT_ROOT }]);
      return await packZip(php);
    } finally {
      php.exit();
    }
  } finally {
    removeDirForce(dir);
  }
}

export async function resolveLaravelBundle({ version, cacheDir, log }) {
  const major = validateLaravelVersion(version);
  const archive = join(cacheDir, `laravel-${major}.zip`);
  if (existsSync(archive)) return { version: major, zipBytes: readFileSync(archive) };

  const zipBytes = await buildBundle(major, cacheDir, log);
  writeFileAtomic(archive, zipBytes);
  return { version: major, zipBytes };
}
