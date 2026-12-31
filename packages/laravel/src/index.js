import { randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  DEFAULT_CMS_STATE_PATHS,
  DOCUMENT_ROOT,
  EXIT_CODES,
  PlaygroundError,
  phpSingleQuote,
  runPhpCode,
} from '@cms-playground/core';
import metadata from './metadata.js';
import { resolveLaravelBundle, validateLaravelVersion } from './bundle.js';

export { validateLaravelVersion };

export function detectLaravelAutoMount(dir) {
  const root = resolve(dir);
  if (!statSync(join(root, 'artisan'), { throwIfNoEntry: false })?.isFile()) return null;

  try {
    const composer = JSON.parse(readFileSync(join(root, 'composer.json'), 'utf8'));
    if (!composer?.require?.['laravel/framework']) return null;
  } catch {
    return null;
  }

  // Overlay source on the sandbox. Never mount the host's .env, database,
  // compiled caches or vendor tree implicitly.
  const mounts = [
    'app', 'config', 'lang', 'public', 'resources', 'routes',
    'database/migrations', 'database/seeders', 'database/factories',
  ]
    .filter((name) => statSync(join(root, name), { throwIfNoEntry: false })?.isDirectory())
    .map((name) => ({ hostPath: join(root, name), vfsPath: `${DOCUMENT_ROOT}/${name}` }));

  return mounts.length ? { kind: 'laravel-app', mounts } : null;
}

async function runArtisan({ command }, { php, documentRoot, log }) {
  if (typeof command !== 'string' || !command.trim()) {
    throw new PlaygroundError('runArtisan requires a non-empty command.', {
      code: 'invalid_blueprint_step', exitCode: EXIT_CODES.VALIDATION,
    });
  }

  // A Blueprint shares the running site's filesystem. Use the Laravel console
  // kernel directly, since php.cli() cannot reuse an active php.run() instance.
  const code = `
    chdir(${phpSingleQuote(documentRoot)});
    require 'vendor/autoload.php';
    $app = require 'bootstrap/app.php';
    $kernel = $app->make(Illuminate\\Contracts\\Console\\Kernel::class);
    try {
        $status = $kernel->call(${phpSingleQuote(command + ' --no-interaction')});
        echo $kernel->output();
        exit($status);
    } catch (Throwable $e) {
        echo $e->getMessage();
        exit(1);
    }
  `;
  try {
    const response = await runPhpCode(php, code);
    if (response.text.trim()) log?.(response.text.trim());
  } catch (cause) {
    const detail = cause.response?.errors || cause.response?.text || cause.message;
    throw new PlaygroundError(`Artisan failed: ${detail.trim()}`, { code: 'artisan_failed', cause });
  }
}

async function configure({ php, documentRoot, url, site, remote, log }) {
  for (const file of ['artisan', 'bootstrap/app.php', 'public/index.php', 'vendor/autoload.php']) {
    if (!php.fileExists(`${documentRoot}/${file}`)) {
      throw new PlaygroundError(`Missing Laravel file ${file}. Use the project root and run composer install first.`, {
        code: 'invalid_laravel_site', exitCode: EXIT_CODES.VALIDATION,
      });
    }
  }

  const version = await runPhpCode(php, `
    require ${phpSingleQuote(documentRoot + '/vendor/autoload.php')};
    echo Illuminate\\Foundation\\Application::VERSION;
  `);

  const env = `${documentRoot}/.env`;
  const db = `${documentRoot}/database/database.sqlite`;
  if (!site || (remote && !php.fileExists(env))) {
    // Bootstrap a fresh sandbox or a remote restore. The remote state omits
    // .env, so a restored site gets its own key and retains the saved database.
    const key = randomBytes(32).toString('base64');
    php.writeFile(env, [
      'APP_NAME=Laravel', 'APP_ENV=local', `APP_KEY=base64:${key}`, 'APP_DEBUG=false',
      `APP_URL=${new URL(url).origin}`, 'DB_CONNECTION=sqlite', 'SESSION_DRIVER=database',
      'CACHE_STORE=database', 'QUEUE_CONNECTION=database', 'MAIL_MAILER=log', '',
    ].join('\n'));

    if (!php.fileExists(db)) {
      php.writeFile(db, '');
      await runArtisan({ command: 'migrate --force' }, { php, documentRoot, log });
    }
  }
  return { version: version.text.trim() };
}

export const laravelAdapter = {
  ...metadata,
  publicDir: 'public',
  statePaths: DEFAULT_CMS_STATE_PATHS.laravel,
  validateVersion: validateLaravelVersion,
  resolveBundle: resolveLaravelBundle,
  configure,
  detectAutoMount: detectLaravelAutoMount,
  getFileNotFoundAction(path) {
    if (path.endsWith('.php')) return { type: '404' };
    return { type: 'internal-redirect', uri: '/index.php' };
  },
  blueprintSteps: { runArtisan },
  blueprintStepSchemas: {
    runArtisan: {
      requiredFields: ['command'],
      stringFields: ['command'],
      description: 'Run an Artisan command with arguments in the current Laravel application',
    },
  },
};
