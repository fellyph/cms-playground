import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { EXIT_CODES, PlaygroundError } from '@cms-playground/core';
import {
  PROJECT_CONFIG_FILENAME,
  findProjectConfigPath,
  loadProjectConfig,
  run,
  validateProjectConfig,
} from '../src/cli.js';

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'cms-playground-cfg-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

async function captureLogs(fn) {
  const lines = [];
  const origLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    const result = await fn();
    return { result, output: lines.join('\n') };
  } finally {
    console.log = origLog;
  }
}

describe('@cms-playground/cli .cms-playground.json project config', () => {
  it('walks up directories to find .cms-playground.json and resolves relative mount specs', () => {
    const root = makeTempDir();
    const nested = join(root, 'packages', 'plugin-a');
    mkdirSync(nested, { recursive: true });

    const cfgPath = join(root, PROJECT_CONFIG_FILENAME);
    writeFileSync(
      cfgPath,
      JSON.stringify({
        cms: 'joomla',
        version: '5.4',
        php: '8.3',
        blueprint: './bp.json',
        mounts: ['./src:/var/www/html/plugins/system/demo'],
      })
    );

    assert.equal(findProjectConfigPath(nested), cfgPath);
    const loaded = loadProjectConfig(nested);
    assert.equal(loaded.path, cfgPath);
    assert.equal(loaded.config.cms, 'joomla');
    assert.equal(loaded.config.mounts[0].hostPath, join(root, 'src'));
    assert.equal(loaded.config.mounts[0].vfsPath, '/var/www/html/plugins/system/demo');
  });

  it('rejects malformed JSON, unknown keys, blank strings, and invalid ports with exit code 2', () => {
    const dir = makeTempDir();
    const cfgPath = join(dir, PROJECT_CONFIG_FILENAME);

    writeFileSync(cfgPath, '{not-json');
    assert.throws(
      () => loadProjectConfig(dir),
      (err) => err instanceof PlaygroundError && err.code === 'invalid_project_config' && err.exitCode === EXIT_CODES.VALIDATION
    );

    assert.throws(
      () => validateProjectConfig({ cms: '   ' }, cfgPath),
      (err) => err instanceof PlaygroundError && err.exitCode === EXIT_CODES.VALIDATION && err.pointer === '/cms'
    );

    assert.throws(
      () => validateProjectConfig({ unknownField: true }, cfgPath),
      (err) => err instanceof PlaygroundError && err.exitCode === EXIT_CODES.VALIDATION && err.pointer === '/unknownField'
    );

    assert.throws(
      () => validateProjectConfig({ port: 99999 }, cfgPath),
      (err) => err instanceof PlaygroundError && err.exitCode === EXIT_CODES.VALIDATION && err.pointer === '/port'
    );
  });

  it('validates remoteMount, remoteBranch, and remote publish config fields', () => {
    const dir = makeTempDir();
    const cfgPath = join(dir, PROJECT_CONFIG_FILENAME);

    const valid = validateProjectConfig(
      {
        cms: 'wp',
        remoteMount: 'spacefast://acme/demo-site',
        remoteBranch: 'main',
        publishTarget: 'spacefast',
        publishSpace: 'demo-site',
        publishTeam: 'acme',
        publishAccess: 'team',
      },
      cfgPath
    );

    assert.equal(valid.remoteMount, 'spacefast://acme/demo-site');
    assert.equal(valid.remoteBranch, 'main');
    assert.equal(valid.publishTarget, 'spacefast');
    assert.equal(valid.publishSpace, 'demo-site');
    assert.equal(valid.publishTeam, 'acme');
    assert.equal(valid.publishAccess, 'team');

    for (const field of ['remoteMount', 'remoteBranch', 'publishTarget', 'publishSpace', 'publishTeam', 'publishAccess']) {
      assert.throws(
        () => validateProjectConfig({ [field]: '   ' }, cfgPath),
        (err) => err instanceof PlaygroundError && err.code === 'invalid_project_config' && err.exitCode === EXIT_CODES.VALIDATION && err.pointer === `/${field}`
      );
    }

    assert.throws(
      () => validateProjectConfig({ publishAccess: 'secret' }, cfgPath),
      (err) => err instanceof PlaygroundError && err.code === 'invalid_project_config' && err.exitCode === EXIT_CODES.VALIDATION && err.pointer === '/publishAccess'
    );
  });

  it('resolves CMS, blueprint, site, and precedence (CLI > env > .cms-playground.json) in run()', async () => {
    const root = makeTempDir();
    const subDir = join(root, 'sub');
    const siteDir = join(root, 'wp-site');
    const joomlaSiteDir = join(root, 'joomla-site');
    mkdirSync(subDir, { recursive: true });
    mkdirSync(siteDir, { recursive: true });
    mkdirSync(joomlaSiteDir, { recursive: true });

    writeFileSync(join(siteDir, 'wp-config.php'), "<?php\ndefine('WP_DEBUG', false);\n");
    writeFileSync(join(joomlaSiteDir, 'configuration.php'), "<?php\nclass JConfig { public $sitename = 'J'; }\n");
    writeFileSync(
      join(root, 'config-bp.json'),
      JSON.stringify({ steps: [{ step: 'writeFile', path: 'from-config.txt', data: 'cfg' }] })
    );
    writeFileSync(
      join(subDir, 'override-bp.json'),
      JSON.stringify({ steps: [{ step: 'writeFile', path: 'from-override.txt', data: 'cli' }] })
    );
    writeFileSync(
      join(root, PROJECT_CONFIG_FILENAME),
      JSON.stringify({
        cms: 'wp',
        site: './wp-site',
        blueprint: './config-bp.json',
        php: '8.3',
      })
    );

    // 1. Subdirectory inherits .cms-playground.json from parent automatically
    const fromCfg = await captureLogs(() => run(['run-blueprint', '--json'], { cwd: subDir, env: {} }));
    assert.equal(fromCfg.result, EXIT_CODES.OK);
    const cfgPayload = JSON.parse(fromCfg.output).data;
    assert.equal(cfgPayload.cms, 'wp');
    assert.equal(cfgPayload.phpVersion, '8.3');
    assert.equal(readFileSync(join(siteDir, 'from-config.txt'), 'utf8'), 'cfg');

    // 2. Environment variables override .cms-playground.json
    const fromEnv = await captureLogs(() =>
      run(['run-blueprint', '--json'], {
        cwd: subDir,
        env: { CMS_PLAYGROUND_PHP: '8.4' },
      })
    );
    assert.equal(fromEnv.result, EXIT_CODES.OK);
    assert.equal(JSON.parse(fromEnv.output).data.phpVersion, '8.4');

    // 3. Explicit CLI flags override both env and .cms-playground.json
    const fromCli = await captureLogs(() =>
      run(
        [
          'run-blueprint',
          '--joomla',
          `--site=${joomlaSiteDir}`,
          '--blueprint=./override-bp.json',
          '--php=8.5',
          '--json',
        ],
        {
          cwd: subDir,
          env: { CMS_PLAYGROUND_CMS: 'wp', CMS_PLAYGROUND_PHP: '8.4' },
        }
      )
    );
    assert.equal(fromCli.result, EXIT_CODES.OK);
    const cliPayload = JSON.parse(fromCli.output).data;
    assert.equal(cliPayload.cms, 'joomla');
    assert.equal(cliPayload.phpVersion, '8.5');
    assert.equal(readFileSync(join(joomlaSiteDir, 'from-override.txt'), 'utf8'), 'cli');
  });
});
