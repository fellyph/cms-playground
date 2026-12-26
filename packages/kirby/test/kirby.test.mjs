import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { bootPhp, runPhpWithData } from '@cms-playground/core';
import {
  detectKirbyAutoMount,
  kirbyAdapter,
  kirbyDownloadUrl,
  validateKirbyVersion,
} from '../src/index.js';

describe('@cms-playground/kirby', () => {
  it('builds Kirby download URLs and rejects invalid versions', () => {
    assert.equal(validateKirbyVersion(null), 'latest');
    assert.equal(validateKirbyVersion('v5.6.4'), '5.6.4');
    assert.equal(
      kirbyDownloadUrl('latest'),
      'https://github.com/getkirby/starterkit/archive/refs/heads/main.zip'
    );
    assert.equal(
      kirbyDownloadUrl('5.6.4'),
      'https://github.com/getkirby/starterkit/archive/refs/tags/5.6.4.zip'
    );
    assert.throws(() => kirbyDownloadUrl('../evil'), /Invalid Kirby version/);
  });

  it('routes non-PHP paths to /index.php and missing .php files to 404', () => {
    assert.deepEqual(kirbyAdapter.getFileNotFoundAction('/panel'), {
      type: 'internal-redirect',
      uri: '/index.php',
    });
    assert.deepEqual(kirbyAdapter.getFileNotFoundAction('/notes/exploring-the-universe'), {
      type: 'internal-redirect',
      uri: '/index.php',
    });
    assert.deepEqual(kirbyAdapter.getFileNotFoundAction('/missing.php'), { type: '404' });
  });

  it('updates site title and creates pages via blueprint steps', async () => {
    const php = await bootPhp({ phpVersion: '8.4' });
    try {
      php.mkdir('/var/www/html/content');
      php.writeFile('/var/www/html/content/site.txt', 'Title: Old Title\n\n----\n\nAuthor: Kirby\n');

      await kirbyAdapter.blueprintSteps.setSiteTitle(
        { title: 'Kirby $1 Playground' },
        { php, documentRoot: '/var/www/html' }
      );

      const siteTxt = php.readFileAsText('/var/www/html/content/site.txt');
      assert.match(siteTxt, /^Title: Kirby \$1 Playground$/m);
      assert.match(siteTxt, /Author: Kirby/);

      await kirbyAdapter.blueprintSteps.createPage(
        { slug: 'hello', title: 'Hello World', template: 'note', content: { Text: 'Welcome!' } },
        { php, documentRoot: '/var/www/html' }
      );

      const pageTxt = php.readFileAsText('/var/www/html/content/hello/note.txt');
      assert.match(pageTxt, /Title: Hello World/);
      assert.match(pageTxt, /Text: Welcome!/);
    } finally {
      php.exit();
    }
  });

  it('detects Kirby plugin, content, and site directories for --auto-mount', () => {
    const root = mkdtempSync(join(tmpdir(), 'cms-playground-kirby-am-'));

    try {
      const pluginDir = join(root, 'my-kirby-plugin');
      mkdirSync(pluginDir);
      writeFileSync(pluginDir + '/index.php', "<?php\nKirby::plugin('demo/my-plugin', []);\n");
      const pluginRes = detectKirbyAutoMount(pluginDir);
      assert.equal(pluginRes.kind, 'kirby-plugin');
      assert.equal(pluginRes.mounts[0].vfsPath, '/var/www/html/site/plugins/my-kirby-plugin');

      const contentDir = join(root, 'my-content');
      mkdirSync(contentDir);
      writeFileSync(join(contentDir, 'site.txt'), 'Title: Demo\n');
      const contentRes = detectKirbyAutoMount(contentDir);
      assert.equal(contentRes.kind, 'kirby-content');
      assert.equal(contentRes.mounts[0].vfsPath, '/var/www/html/content');

      const siteDir = join(root, 'my-site');
      mkdirSync(join(siteDir, 'config'), { recursive: true });
      mkdirSync(join(siteDir, 'templates'), { recursive: true });
      const siteRes = detectKirbyAutoMount(siteDir);
      assert.equal(siteRes.kind, 'kirby-site');
      assert.equal(siteRes.mounts[0].vfsPath, '/var/www/html/site');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('follows the Panel redirects to the login form and signs in with the last session cookie', async () => {
    const url = 'http://127.0.0.1:8790';
    const methodPath = '/panel/login/method/password';
    const redirect = (cookie) => ({
      headers: { location: [`${url}${methodPath}`], ...(cookie && { 'set-cookie': [cookie] }) },
    });
    const replies = [
      redirect('kirby_session=s1; Path=/'),
      redirect(),
      { headers: { 'set-cookie': ['kirby_session=s2; Path=/'] }, body: Buffer.from('{"csrf":"token"}') },
      { headers: { 'set-cookie': ['kirby_session=s3; Path=/'] }, body: Buffer.from('{"status":"ok"}') },
    ];
    const requests = [];
    const result = await kirbyAdapter.autoLogin({
      url,
      username: 'admin@example.com',
      password: 'pw',
      async dispatch(request) {
        requests.push(request);
        return replies.shift();
      },
    });

    assert.deepEqual(
      requests.map(({ method, url: path, headers }) => [method, path, headers.cookie]),
      [
        ['GET', '/panel/login', undefined],
        ['GET', methodPath, 'kirby_session=s1'],
        ['GET', methodPath, 'kirby_session=s1'],
        ['POST', '/api/auth/login', 'kirby_session=s2'],
      ]
    );
    assert.equal(requests.at(-1).headers['x-csrf'], 'token');
    // Kirby 5 answers with an error when `long` is missing.
    assert.deepEqual(JSON.parse(requests.at(-1).body), { email: 'admin@example.com', password: 'pw', long: false });
    assert.deepEqual(result, { status: 302, location: '/panel', cookies: ['kirby_session=s3; Path=/'] });
  });

  it('stops following redirects when the login form never loads', async () => {
    let gets = 0;
    const result = await kirbyAdapter.autoLogin({
      url: 'http://127.0.0.1:8790',
      username: 'admin@example.com',
      password: 'pw',
      async dispatch({ method }) {
        if (method === 'GET') gets += 1;
        return { headers: method === 'GET' ? { location: ['/panel/login'] } : {} };
      },
    });
    assert.equal(gets, 6);
    assert.equal(result.location, '/panel');
  });

  it('updates only a local URL in the config of an existing site', async () => {
    const php = await bootPhp();
    const documentRoot = '/var/www/html';
    const configPath = `${documentRoot}/site/config/config.php`;
    const configure = async (config) => {
      php.writeFile(configPath, config);
      await kirbyAdapter.configure({ php, documentRoot, url: 'http://127.0.0.1:8790', password: 'pw', site: '/tmp/site' });
      return php.readFileAsText(configPath);
    };
    try {
      php.mkdir(`${documentRoot}/site/config`);
      assert.equal(
        await configure("<?php\nreturn ['url' => 'http://127.0.0.1:9000', 'debug' => true];\n"),
        "<?php\nreturn ['url' => 'http://127.0.0.1:8790', 'debug' => true];\n"
      );
      for (const config of [
        "<?php\nreturn ['url' => 'https://example.com'];\n",
        "<?php\n// No URL here.\nreturn ['debug' => true];\n",
      ]) {
        assert.equal(await configure(config), config);
      }
    } finally {
      php.exit();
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
        echo password_verify($data['password'], file_get_contents('/var/www/html/site/accounts/abc/.htpasswd')) ? 'yes' : 'no';
        `
      );
      return text === 'yes';
    };
    try {
      php.mkdir('/var/www/html/site/accounts/abc');
      php.writeFile('/var/www/html/site/accounts/abc/.htpasswd', 'old');

      const preparedCredentials = { username: 'editor', password: 'stored' };
      assert.deepEqual(
        await kirbyAdapter.reconfigurePrepared({ ...options, password: 'new-secret', preparedCredentials }),
        preparedCredentials
      );
      assert.equal(await accepts('new-secret'), false);

      assert.deepEqual(
        await kirbyAdapter.reconfigurePrepared({ ...options, password: 'new-secret', preparedCredentials: null }),
        { username: 'admin@example.com', password: 'new-secret' }
      );
      assert.equal(await accepts('new-secret'), true);
    } finally {
      php.exit();
    }
  });
});
