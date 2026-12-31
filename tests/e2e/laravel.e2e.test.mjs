// Live CLI checks against the Laravel application, its database and Artisan.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createMcpServer } from '@cms-playground/cli';
import { DOCUMENT_ROOT, bootPhp, mountDirectories, unpackZip } from '@cms-playground/core/runtime';
import { createTempDir, runCliProcess, startCliServer } from './helpers.mjs';

async function laravel(command, ...args) {
  const res = await runCliProcess([command, '--laravel', '--json', ...args], { timeoutMs: 220_000 });
  assert.equal(res.exitCode, 0, res.stderr || res.stdout);
  return JSON.parse(res.stdout).data;
}

function tempDir(t) {
  const tmp = createTempDir('e2e-laravel-');
  t.after(tmp.cleanup);
  return tmp.dir;
}

function startLaravel(...args) {
  return startCliServer(['--laravel', '--port=0', ...args], { expectAdmin: false, startupTimeoutMs: 220_000 });
}

const routes = String.raw`<?php
use Illuminate\Support\Facades\Route;
Route::view('/', 'home');
Route::get('/hello/{name}', fn ($name) => response()->json([$name, request('from')]));
`;

async function initializeSite(dir) {
  const site = join(dir, 'site');
  const blueprint = join(dir, 'seed.json');
  const steps = [
    { step: 'runArtisan', command: 'make:controller WelcomeController' },
    {
      step: 'runPHP',
      code: `$db = new PDO('sqlite:database/database.sqlite');
        $db->exec("INSERT INTO users (name, email, password) VALUES ('Saved headline', 'test@example.com', 'unused')");`,
    },
    { step: 'writeFile', path: 'routes/web.php', data: routes },
    {
      step: 'writeFile',
      path: 'resources/views/home.blade.php',
      data: String.raw`<!doctype html><link rel="stylesheet" href="/theme.css">
        <h1>{{ \App\Models\User::firstOrFail()->name }}</h1>`,
    },
    { step: 'writeFile', path: 'public/theme.css', data: 'body { color: teal; }' },
  ];
  writeFileSync(blueprint, JSON.stringify({ steps }));
  const result = await laravel('run-blueprint', `--site=${site}`, '--reset', `--blueprint=${blueprint}`);
  assert.equal(result.stepsRun, steps.length);
  return site;
}

describe('Laravel live E2E', () => {
  it('fetches the Laravel welcome page with no PHP errors on PHP 8.3', async () => {
    const home = await laravel('fetch', '/', '--php=8.3', '--verify-status=200', '--fail-on-php-error', '--summary');
    assert.equal(home.cms, 'laravel');
    assert.equal(home.phpVersion, '8.3');
    assert.match(home.version, /^13\./);
    assert.match(home.title, /Laravel/i);
    assert.deepEqual(home.phpErrors, []);
    const cache = await laravel('cache', 'ls');
    assert.ok(cache.buckets.some((bucket) => bucket.name === 'laravel' && bucket.files > 0));
  });

  it('runs mounted migrations during Laravel 12 setup and reports them through Artisan', async (t) => {
    const migrations = tempDir(t);
    writeFileSync(join(migrations, '2026_01_01_000000_create_demos.php'), String.raw`<?php
      return new class extends Illuminate\Database\Migrations\Migration {
          public function up(): void {
              Illuminate\Support\Facades\Schema::create('demos', fn ($table) => $table->id());
          }
      };
    `);
    const res = await runCliProcess([
      'cli', '--laravel=12', '--json', '--php=8.3',
      `--mount-before-install=${migrations}:${DOCUMENT_ROOT}/database/migrations`,
      '--', 'migrate:status',
    ], { timeoutMs: 220_000 });
    assert.equal(res.exitCode, 0, res.stderr || res.stdout);
    const result = JSON.parse(res.stdout).data;
    assert.match(result.version, /^12\./);
    assert.match(result.stdout, /create_demos.*Ran/);
  });

  it('serves only public/ and routes requests through Laravel across workers', async (t) => {
    const dir = tempDir(t);
    const ready = join(dir, 'ready.json');
    const assets = join(dir, 'assets');
    mkdirSync(assets);
    writeFileSync(join(assets, 'hello.txt'), 'mounted');
    const server = await startLaravel(
      '--workers=2', `--ready-file=${ready}`,
      `--mount=${assets}:${DOCUMENT_ROOT}/public/assets`,
    );
    try {
      const receipt = JSON.parse(readFileSync(ready, 'utf8'));
      assert.equal(receipt.url, server.url);
      assert.equal(receipt.phpVersion, '8.4');
      assert.equal(receipt.workers, 2);
      assert.equal(receipt.adminUrl, null);
      assert.equal(receipt.username, null);
      assert.equal(receipt.password, null);
      assert.doesNotMatch(server.getStdout(), /Admin:|Login:/);

      const [home, health] = await Promise.all(['/', '/up'].map((path) => fetch(server.url + path)));
      assert.equal(home.status, 200);
      assert.match(await home.text(), /Laravel/i);
      assert.equal(health.status, 200);
      const asset = await fetch(`${server.url}/assets/hello.txt`);
      assert.equal(await asset.text(), 'mounted');
      for (const path of ['/.env', '/composer.json', '/database/database.sqlite', '/missing']) {
        const response = await fetch(server.url + path);
        assert.equal(response.status, 404, path);
      }
    } finally {
      assert.equal((await server.stop()).code, 0);
    }
    assert.equal(existsSync(ready), false);
  });

  it('persists Blueprint routes, Blade templates and migrated SQLite data across Artisan and fetch', async (t) => {
    const site = await initializeSite(tempDir(t));
    assert.ok(existsSync(join(site, 'app/Http/Controllers/WelcomeController.php')));
    const env = readFileSync(join(site, '.env'), 'utf8');
    assert.match(env, /^APP_KEY=base64:[A-Za-z0-9+/]{43}=$/m);
    const app = `--site=${site}`;
    const artisan = await laravel('cli', app, '--php=8.5', '--', 'route:list', '--json');
    assert.equal(artisan.phpVersion, '8.5');
    assert.ok(JSON.parse(artisan.stdout).some((route) => route.uri === 'hello/{name}'));
    const page = await laravel('fetch', '/', app, '--body', '--verify-status=200');
    assert.match(page.body, /<h1>Saved headline<\/h1>/);
    assert.equal(readFileSync(join(site, '.env'), 'utf8'), env);
    const invalid = await runCliProcess(['cli', '--laravel', app, '--json', '--', 'no-such-command']);
    assert.equal(invalid.exitCode, 1);
    assert.equal(JSON.parse(invalid.stdout).data.exitCode, 1);

    const blueprint = join(site, 'invalid.json');
    writeFileSync(blueprint, JSON.stringify({ steps: [{ step: 'runArtisan', command: 'no-such-command' }] }));
    const failed = await runCliProcess(['run-blueprint', '--laravel', app, '--json', `--blueprint=${blueprint}`]);
    assert.equal(failed.exitCode, 1);
    const { error } = JSON.parse(failed.stderr);
    assert.equal(error.code, 'artisan_failed');
    assert.equal(error.pointer, '/steps/0');
    assert.match(error.message, /no-such-command/);
  });

  it('shares Artisan maintenance state with HTTP requests on a running MCP playground', async (t) => {
    const mcp = createMcpServer();
    t.after(() => mcp.closeAll());
    let requestId = 0;
    async function call(name, args) {
      const { result } = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: ++requestId,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      assert.equal(result.isError, false, result.content[0].text);
      return JSON.parse(result.content[0].text);
    }

    const { id } = await call('start_playground', { cms: 'laravel' });
    for (const [command, expected] of [['down', 503], ['up', 200]]) {
      const artisan = await call('run_cms_cli', { id, args: [command] });
      assert.equal(artisan.exitCode, 0, artisan.stderr);
      const page = await call('fetch_page', { id, path: '/' });
      assert.equal(page.status, expected, page.body.slice(0, 300));
      if (command === 'up') assert.match(page.body, /Laravel/i);
    }
  });

  it('detects an existing app and auto-mounts its routes with path and query parameters', async (t) => {
    const dir = tempDir(t);
    mkdirSync(join(dir, 'routes'));
    writeFileSync(join(dir, 'artisan'), '<?php');
    writeFileSync(join(dir, 'composer.json'), JSON.stringify({ require: { 'laravel/framework': '^13.0' } }));
    writeFileSync(join(dir, 'routes/web.php'), routes);
    const doctor = await laravel('doctor', `--cwd=${dir}`, '--port=0');
    assert.equal(doctor.checks.find((c) => c.name === 'auto-mount').details.kind, 'laravel-app');
    const dryRun = await laravel('start', `--auto-mount=${dir}`, '--dry-run');
    assert.equal(dryRun.autoMount.kind, 'laravel-app');
    const page = await laravel('fetch', '/hello/Ada?from=CLI', `--auto-mount=${dir}`, '--body', '--verify-status=200');
    assert.deepEqual(JSON.parse(page.body), ['Ada', 'CLI']);
  });

  it('publishes the Blade page and assets, then boots a restored full snapshot', async (t) => {
    const dir = tempDir(t);
    const site = await initializeSite(dir);
    const out = join(dir, 'dist');
    const published = await laravel('publish-static', `--site=${site}`, `--output=${out}`, '--fail-on-error');
    assert.deepEqual(published.errors, []);
    assert.match(readFileSync(join(out, 'index.html'), 'utf8'), /Saved headline/);
    assert.match(readFileSync(join(out, 'theme.css'), 'utf8'), /color: teal/);
    assert.equal(existsSync(join(out, '.env')), false);

    const archive = join(dir, 'app.zip');
    const restored = join(dir, 'restored');
    await laravel('build-snapshot', `--site=${site}`, `--output=${archive}`);
    mkdirSync(restored);
    const php = await bootPhp();
    try {
      await mountDirectories(php, [{ hostPath: restored, vfsPath: DOCUMENT_ROOT }]);
      await unpackZip(php, readFileSync(archive));
    } finally {
      php.exit();
    }
    const page = await laravel('fetch', '/', `--site=${restored}`, '--body', '--verify-status=200');
    assert.match(page.body, /Saved headline/);
  });

  it('restores routes, views and SQLite on a cold file remote boot without syncing .env or vendor', async (t) => {
    const dir = tempDir(t);
    const site = await initializeSite(dir);
    const remote = `--remote-mount=${pathToFileURL(join(dir, 'store')).href}`;
    const database = 'database/database.sqlite';
    const push = await laravel('sync', remote, `--site=${site}`, '--direction=push');
    const files = Object.keys(push.manifest.files);
    assert.ok(files.includes(database));
    assert.ok(!files.some((file) => file === '.env' || file.startsWith('vendor/')));
    const status = await laravel('sync', remote, `--site=${site}`, '--direction=status');
    assert.equal(status.dirty, false);
    const copy = join(dir, 'copy');
    await laravel('sync', remote, `--site=${copy}`, '--direction=pull');
    assert.deepEqual(readFileSync(join(copy, database)), readFileSync(join(site, database)));

    const server = await startLaravel(remote);
    try {
      const page = await fetch(`${server.url}/`);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /<h1>Saved headline<\/h1>/);
    } finally {
      assert.equal((await server.stop()).code, 0);
    }
  });
});
