import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { bootPhp, runPhpCode, runPhpWithData } from '@cms-playground/core';
import {
  detectDrupalAutoMount,
  drupalAdapter,
  drupalDownloadUrl,
  validateDrupalVersion,
} from '../src/index.js';

describe('@cms-playground/drupal', () => {
  it('builds Drupal download URLs and rejects invalid versions', () => {
    assert.equal(validateDrupalVersion(null), drupalAdapter.defaultVersion);
    assert.equal(validateDrupalVersion('default'), drupalAdapter.defaultVersion);
    assert.equal(drupalDownloadUrl(), 'https://ftp.drupal.org/files/projects/drupal-11.4.13.zip');
    assert.equal(validateDrupalVersion('11.4.13'), '11.4.13');
    assert.equal(drupalDownloadUrl('latest'), 'https://www.drupal.org/download-latest/zip');
    assert.equal(drupalDownloadUrl('11.4.13'), 'https://ftp.drupal.org/files/projects/drupal-11.4.13.zip');
    assert.throws(() => drupalDownloadUrl('../evil'), /Invalid Drupal version/);
  });

  it('requests the intl PHP extension', () => {
    assert.ok(drupalAdapter.phpExtensions.includes('intl'));
  });

  it('routes non-PHP paths to /index.php and missing .php files to 404', () => {
    assert.deepEqual(drupalAdapter.getFileNotFoundAction('/user/login'), {
      type: 'internal-redirect',
      uri: '/index.php',
    });
    assert.deepEqual(drupalAdapter.getFileNotFoundAction('/node/1'), {
      type: 'internal-redirect',
      uri: '/index.php',
    });
    assert.deepEqual(drupalAdapter.getFileNotFoundAction('/missing.php'), { type: '404' });
  });

  it('validates inputs for setAdminTheme, setFrontPage, and createNode blueprint steps', async () => {
    await assert.rejects(
      () => drupalAdapter.blueprintSteps.setAdminTheme({ theme: '../evil' }, {}),
      /Invalid Drupal theme machine name/
    );
    await assert.rejects(
      () => drupalAdapter.blueprintSteps.setFrontPage({ path: 'node' }, {}),
      /Invalid Drupal front page path/
    );
    await assert.rejects(
      () => drupalAdapter.blueprintSteps.createNode({ title: '' }, {}),
      /non-empty "title"/
    );
    await assert.rejects(
      () => drupalAdapter.blueprintSteps.createNode({ title: 'Hello', type: '../bad' }, {}),
      /Invalid Drupal content type/
    );
  });

  it('detects Drupal module and theme *.info.yml manifests for --auto-mount', () => {
    const root = mkdtempSync(join(tmpdir(), 'cms-playground-drupal-am-'));

    try {
      const modDir = join(root, 'hello_world');
      mkdirSync(modDir);
      writeFileSync(
        join(modDir, 'hello_world.info.yml'),
        "name: Hello World\ntype: module\ncore_version_requirement: ^11\n"
      );
      const modRes = detectDrupalAutoMount(modDir);
      assert.equal(modRes.kind, 'drupal-module');
      assert.equal(modRes.slug, 'hello_world');
      assert.equal(modRes.mounts[0].vfsPath, '/var/www/html/modules/custom/hello_world');
      assert.equal(typeof modRes.postMount, 'function');

      const themeDir = join(root, 'my_theme');
      mkdirSync(themeDir);
      writeFileSync(
        join(themeDir, 'my_theme.info.yml'),
        "name: My Theme\ntype: theme\nbase theme: stark\ncore_version_requirement: ^11\n"
      );
      const themeRes = detectDrupalAutoMount(themeDir);
      assert.equal(themeRes.kind, 'drupal-theme');
      assert.equal(themeRes.slug, 'my_theme');
      assert.equal(themeRes.mounts[0].vfsPath, '/var/www/html/themes/custom/my_theme');
      assert.equal(typeof themeRes.postMount, 'function');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('sets the given password on a prepared site only when it has no stored credentials', async () => {
    const php = await bootPhp();
    const documentRoot = '/var/www/html';
    const options = { php, documentRoot, url: 'http://127.0.0.1:8790', preparedUrl: 'http://127.0.0.1:8790' };
    const accepts = async (password) => {
      const { text } = await runPhpWithData(
        php,
        { password },
        `
        $db = new PDO('sqlite:/var/www/html/sites/default/files/.ht.sqlite');
        $hash = $db->query("SELECT pass FROM users_field_data WHERE uid = 1")->fetchColumn();
        echo password_verify($data['password'], $hash) ? 'yes' : 'no';
        `
      );
      return text === 'yes';
    };
    try {
      php.mkdir('/var/www/html/sites/default/files');
      await runPhpCode(
        php,
        `
        $db = new PDO('sqlite:/var/www/html/sites/default/files/.ht.sqlite');
        $db->exec("CREATE TABLE users_field_data (uid INT, pass TEXT)");
        $db->exec("INSERT INTO users_field_data VALUES (1, 'old')");
        `
      );

      const preparedCredentials = { username: 'editor', password: 'stored' };
      assert.deepEqual(
        await drupalAdapter.reconfigurePrepared({ ...options, password: 'new-secret', preparedCredentials }),
        preparedCredentials
      );
      assert.equal(await accepts('new-secret'), false);

      assert.deepEqual(
        await drupalAdapter.reconfigurePrepared({ ...options, password: 'new-secret', preparedCredentials: null }),
        { username: 'admin', password: 'new-secret' }
      );
      assert.equal(await accepts('new-secret'), true);
    } finally {
      php.exit();
    }
  });
});
