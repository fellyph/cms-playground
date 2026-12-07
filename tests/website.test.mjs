import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildSite } from '../scripts/build-site.mjs';

const execFileAsync = promisify(execFile);
const rootDir = path.resolve(import.meta.dirname, '..');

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
    assert.ok(entries.includes('favicon.svg'));
    assert.ok(entries.includes('.nojekyll'));

    const html = await fs.readFile(path.join(tmpDir, 'index.html'), 'utf8');
    assert.match(html, new RegExp(`PHP-WASM CLI v${result.version.replaceAll('.', '\\.')}`));
    for (const token of [
      'npx @cms-playground/cli start --joomla',
      'npx @cms-playground/cli start --wp',
      '--drupal',
      '--typo3',
      '--kirby',
      'setup agent',
      'publish-static',
      'fetch',
      'mcp',
      'AGENTS.md',
    ]) {
      assert.ok(html.includes(token), `built website/index.html missing "${token}"`);
    }

    const appJs = await fs.readFile(path.join(tmpDir, 'app.js'), 'utf8');
    for (const token of ['joomla', 'wp', 'drupal', 'typo3', 'kirby', 'setup agent']) {
      assert.ok(appJs.includes(token), `built website/app.js missing "${token}"`);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
