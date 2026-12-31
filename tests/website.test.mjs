import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { buildCliMap, renderCommandHelp } from '../packages/cli/src/map.js';
import { buildCommand } from '../website/builder.js';
import adapters from '../website/adapters.js';
import { buildSite } from '../scripts/build-site.mjs';

const execFileAsync = promisify(execFile);
const rootDir = path.resolve(import.meta.dirname, '..');

test('builder, fallback catalog and help agree with registered CMS adapters', async () => {
  const fallback = buildCliMap();
  const cliHelp = renderCommandHelp(fallback.commands.find(({ id }) => id === 'cli'));
  const startHelp = renderCommandHelp(fallback.commands.find(({ id }) => id === 'start'));
  const cli = await import('@cms-playground/cli');
  const registered = cli.buildCliMap().adapters;
  assert.deepEqual(fallback.adapters, registered);
  assert.deepEqual(Object.values(adapters), registered);
  for (const adapter of registered) {
    const cms = adapter.name;
    const flag = `--${cms}`;
    assert.ok(startHelp.split('\n').some((line) => line.includes(flag) && line.includes(adapter.supportedPhp.join(', '))));
    assert.equal(cliHelp.includes(flag), Boolean(adapter.cliEntrypoint));
    if (adapter.cliEntrypoint) assert.ok(cliHelp.includes(adapter.cliEntrypoint));

    for (const php of adapter.supportedPhp) {
      const { cliCommand, promptText } = buildCommand({ cms, php });
      const expected = `npx @cms-playground/cli start ${flag}=${adapter.defaultVersion} --php=${php}`;
      assert.equal(cliCommand, expected);
      assert.ok(promptText.includes(expected));
      assert.ok(promptText.includes(`${adapter.label} sandbox on PHP ${php}`));
    }

    const native = buildCommand({ cms, command: 'cli' });
    const expectedCommand = adapter.cliEntrypoint ? 'cli' : 'start';
    const args = { joomla: ' -- user:list', typo3: ' -- cache:flush', laravel: ' -- route:list' };
    const defaults = `${flag}=${adapter.defaultVersion} --php=${adapter.defaultPhp}`;
    assert.equal(native.cliCommand, `npx @cms-playground/cli ${expectedCommand} ${defaults}${args[cms] ?? ''}`);
    assert.ok(native.promptText.includes(native.cliCommand));
  }
});

test('copied Drupal defaults take precedence over CLI environment settings', async () => {
  const { defaultVersion: cmsVersion, defaultPhp: php } = adapters.drupal;
  const { cliCommand, promptText } = buildCommand({ cms: 'drupal', cmsVersion, php });
  const cli = path.join(rootDir, 'packages/cli/bin/cms-playground.mjs');
  const args = cliCommand.split(' ').slice(2);
  const { stdout } = await execFileAsync(process.execPath, [cli, ...args, '--dry-run', '--json'], {
    env: { ...process.env, CMS_PLAYGROUND_VERSION: 'latest', CMS_PLAYGROUND_PHP: '8.5' },
  });
  const { data } = JSON.parse(stdout);
  assert.deepEqual([data.cms, data.version, data.phpVersion], ['drupal', cmsVersion, php]);
  assert.ok(promptText.includes(cliCommand));
});

test('switching CMS revalidates the PHP version and native command together', () => {
  const joomla = buildCommand({ cms: 'joomla', command: 'cli', php: '8.5' });
  const typo3 = buildCommand({ ...joomla, cms: 'typo3' });
  assert.equal(typo3.php, '8.4');
  assert.equal(typo3.cliCommand, 'npx @cms-playground/cli cli --typo3=13 --php=8.4 -- cache:flush');
  const wp = buildCommand({ ...typo3, cms: 'wp' });
  assert.equal(wp.cliCommand, 'npx @cms-playground/cli start --wp=latest --php=8.4');
  assert.ok(wp.promptText.includes(wp.cliCommand));
  assert.doesNotMatch(wp.promptText, /cache:flush|native|TYPO3/);
  const drupal = buildCommand({ cms: 'drupal', cmsVersion: 'latest' });
  assert.equal(drupal.cliCommand, 'npx @cms-playground/cli start --drupal=latest --php=8.4');
});

test('Laravel commands use the application URL, health route and Artisan', () => {
  const start = buildCommand({ cms: 'laravel', php: '8.2' });
  assert.equal(start.cliCommand, 'npx @cms-playground/cli start --laravel=13 --php=8.4');
  assert.doesNotMatch(start.promptText, /admin|credentials/i);
  const health = buildCommand({ cms: 'laravel', command: 'fetch', autoMount: true });
  assert.equal(health.cliCommand, 'npx @cms-playground/cli fetch /up --laravel=13 --php=8.4 --auto-mount --verify-status=200 --fail-on-php-error');
  const artisan = buildCommand({ cms: 'laravel', cmsVersion: '12', command: 'cli', php: '8.5', autoMount: true });
  assert.equal(artisan.cliCommand, 'npx @cms-playground/cli cli --laravel=12 --php=8.5 --auto-mount -- route:list');
});

test('website/app.js passes Node syntax check', async () => {
  await execFileAsync(process.execPath, ['--check', path.join(rootDir, 'website', 'app.js')]);
});

test('buildSite outputs complete static bundle with .nojekyll and CLI version', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cms-playground-site-'));
  try {
    const result = await buildSite({ outDir: tmpDir });
    const entries = await fs.readdir(tmpDir);

    assert.ok(entries.includes('index.html'));
    assert.ok(entries.includes('styles.css'));
    assert.ok(entries.includes('app.js'));
    const built = await import(pathToFileURL(path.join(tmpDir, 'builder.js')));
    assert.deepEqual(built.buildCommand({ cms: 'wp', php: '7.4' }), buildCommand({ cms: 'wp', php: '7.4' }));
    assert.ok(entries.includes('favicon.svg'));
    assert.ok(entries.includes('.nojekyll'));

    const html = await fs.readFile(path.join(tmpDir, 'index.html'), 'utf8');
    const drupalFlags = `--drupal=${adapters.drupal.defaultVersion} --php=${adapters.drupal.defaultPhp}`;
    const laravelFlags = `--laravel=${adapters.laravel.defaultVersion} --php=${adapters.laravel.defaultPhp}`;
    assert.ok(html.includes(`data-hero-cmd="npx @cms-playground/cli start ${laravelFlags} --auto-mount"`));
    assert.ok(html.includes(`npx @cms-playground/cli fetch /up ${laravelFlags} --auto-mount`));
    assert.ok(html.includes(`data-hero-cmd="npx @cms-playground/cli start ${drupalFlags} --auto-mount"`));
    assert.ok(html.includes(`data-copy-text="npx @cms-playground/cli fetch / ${drupalFlags} --auto-mount`));
    assert.match(html, new RegExp(`PHP-WASM CLI v${result.version.replaceAll('.', '\\.')}`));
    for (const token of [
      'npx @cms-playground/cli start --joomla',
      'npx @cms-playground/cli start --wp',
      '--drupal',
      '--typo3',
      '--kirby',
      'data-prompt-filter="laravel"',
      'data-cms="laravel"',
      'name="cms" value="laravel"',
      '@cms-playground/laravel',
      'setup agent',
      'publish-static',
      'fetch',
      'mcp',
      'AGENTS.md',
    ]) {
      assert.ok(html.includes(token), `built website/index.html missing "${token}"`);
    }

    const appJs = await fs.readFile(path.join(tmpDir, 'app.js'), 'utf8');
    for (const token of ['joomla', 'wp', 'drupal', 'typo3', 'kirby', 'laravel', 'runArtisan', 'migrate:status', 'setup agent']) {
      assert.ok(appJs.includes(token), `built website/app.js missing "${token}"`);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
