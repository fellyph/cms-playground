import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DOCUMENT_ROOT, validateBlueprintSteps } from '@cms-playground/core';
import { laravelAdapter as adapter } from '../src/index.js';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cms-laravel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Laravel adapter', () => {
  it('only serves public/ and routes misses to the front controller', () => {
    assert.equal(adapter.publicDir, 'public');
    assert.equal(adapter.adminPath, null);
    assert.equal(adapter.cliEntrypoint, 'artisan');
    assert.deepEqual(adapter.getFileNotFoundAction('/posts/2'), { type: 'internal-redirect', uri: '/index.php' });
    assert.deepEqual(adapter.getFileNotFoundAction('/missing.php'), { type: '404' });
  });

  it('selects a supported major without passing arbitrary constraints to Composer', () => {
    for (const version of [undefined, 'latest', 'default', '13', 13]) {
      assert.equal(adapter.validateVersion(version), '13');
    }
    assert.equal(adapter.validateVersion('12'), '12');
    for (const version of ['11', '13/foo', '13 || 12', '--help', '../13', '^13']) {
      assert.throws(() => adapter.validateVersion(version), { code: 'invalid_cms_version' });
    }
  });

  it('reuses the cached dependency archive offline without executing Composer', async (t) => {
    const cacheDir = temp(t);
    writeFileSync(join(cacheDir, 'laravel-13.zip'), 'cached');
    const bundle = await adapter.resolveBundle({ version: 'latest', cacheDir });
    assert.equal(Buffer.from(bundle.zipBytes).toString(), 'cached');
  });

  it('rejects a corrupted Composer download before executing it', async (t) => {
    const cacheDir = temp(t);
    writeFileSync(join(cacheDir, 'composer-2.11.4.phar'), 'not Composer');
    await assert.rejects(adapter.resolveBundle({ version: '13', cacheDir }), /checksum/i);
  });

  it('detects Laravel apps and mounts source directories without importing secrets or the host database', (t) => {
    const dir = temp(t);
    for (const path of ['routes', 'resources', 'app', 'public', 'config', 'database', 'storage', 'vendor']) {
      mkdirSync(join(dir, path));
    }
    writeFileSync(join(dir, 'artisan'), '<?php');
    writeFileSync(join(dir, 'composer.json'), '{');
    assert.equal(adapter.detectAutoMount(dir), null);
    writeFileSync(join(dir, 'composer.json'), JSON.stringify({ require: { 'illuminate/support': '*' } }));
    assert.equal(adapter.detectAutoMount(dir), null);
    writeFileSync(join(dir, 'composer.json'), JSON.stringify({ require: { 'laravel/framework': '^13.0' } }));
    const result = adapter.detectAutoMount(dir);
    assert.equal(result.kind, 'laravel-app');
    assert.deepEqual(result.mounts.map((m) => m.vfsPath).sort(),
      ['app', 'config', 'public', 'resources', 'routes'].map((path) => DOCUMENT_ROOT + '/' + path));
  });

  it('validates the runArtisan step and rejects missing commands', () => {
    const check = (step) => validateBlueprintSteps({ steps: [step] }, {
      adapterSteps: adapter.blueprintSteps,
      adapterStepSchemas: adapter.blueprintStepSchemas,
    });
    assert.equal(check({ step: 'runArtisan', command: 'route:list' }), 1);
    for (const command of [undefined, '  ', 1, ['inspire']]) {
      assert.throws(() => check({ step: 'runArtisan', command }), { pointer: '/steps/0/command' });
    }
  });

  it('reports incomplete --site projects without writing to them', async () => {
    const php = { fileExists: (name) => !name.endsWith('vendor/autoload.php') };
    await assert.rejects(adapter.configure({ php, documentRoot: DOCUMENT_ROOT, site: '/tmp/project' }),
      /composer install/i);
  });
});
