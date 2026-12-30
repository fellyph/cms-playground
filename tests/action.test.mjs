import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ACTION_PATH = join(ROOT, 'action.yml');
const CI_PATH = join(ROOT, '.github/workflows/ci.yml');

describe('Reusable GitHub Action (action.yml)', () => {
  it('defines required composite metadata, inputs, outputs, and cache path', () => {
    assert.equal(existsSync(ACTION_PATH), true, 'Missing root action.yml');
    const content = readFileSync(ACTION_PATH, 'utf8');

    assert.match(content, /^name:\s*'CMS Playground'/m);
    assert.match(content, /using:\s*'composite'/);
    assert.match(content, /actions\/setup-node@v\d+/);
    assert.match(content, /actions\/cache@v\d+/);
    assert.match(content, /~\/\.cache\/cms-playground\/\$\{\{\s*inputs\.cms\s*\}\}/);

    for (const input of [
      'cms',
      'version',
      'php',
      'blueprint',
      'auto-mount',
      'mount',
      'mount-before-install',
      'site',
      'output',
      'mode',
      'port',
      'node-version',
      'cache',
      'cli-path',
    ]) {
      assert.match(content, new RegExp(`^  ${input}:`, 'm'), `action.yml missing input "${input}"`);
    }

    for (const output of ['url', 'admin-url', 'username', 'password', 'pid', 'json']) {
      assert.match(content, new RegExp(`^  ${output}:`, 'm'), `action.yml missing output "${output}"`);
    }

    assert.match(content, /--port=/);
    assert.match(content, /--auto-mount/);
    assert.match(content, /--mount=/);
    assert.match(content, /--mount-before-install=/);
  });

  it('supports Laravel in the action and exercises the adapter in CI', () => {
    assert.match(readFileSync(ACTION_PATH, 'utf8'), /CMS adapter name or alias .*laravel/);
    assert.match(readFileSync(CI_PATH, 'utf8'), /cms: \[.*laravel.*\]/);
  });

  it('includes an offline action-self-test job in .github/workflows/ci.yml', () => {
    const ci = readFileSync(CI_PATH, 'utf8');
    assert.match(ci, /^\s{2}action-self-test:/m);
    assert.match(ci, /uses:\s*\.\//);
    assert.match(ci, /cli-path:\s*\.\/packages\/cli\/bin\/cms-playground\.mjs/);
  });
});
