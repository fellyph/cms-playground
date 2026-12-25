import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import { bootPhp, createRemoteSyncSession, runPhpCode, runPhpWithData } from '@cms-playground/core';
import {
  detectTypo3AutoMount,
  ensureTypo3Password,
  typo3Adapter,
  typo3DownloadUrl,
  validateTypo3Version,
} from '../src/index.js';

describe('@cms-playground/typo3', () => {
  it('tracks the active database and file storage in both TYPO3 layouts', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'cms-pg-typo3-state-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const [config, db, files] of [
      ['typo3conf', 'typo3conf/cms-active.sqlite', 'fileadmin'],
      ['config', 'var/sqlite/main.sqlite', 'public/fileadmin'],
    ]) {
      const siteDir = join(root, config);
      const session = createRemoteSyncSession({
        siteDir, adapter: typo3Adapter, remoteMount: `${pathToFileURL(join(root, 'store')).href}#${config}`,
      });
      mkdirSync(join(siteDir, config, 'system'), { recursive: true });
      mkdirSync(dirname(join(siteDir, db)), { recursive: true });
      mkdirSync(join(siteDir, files), { recursive: true });
      writeFileSync(join(siteDir, config, 'system/settings.php'),
        `<?php return ['DB' => ['Connections' => ['Default' => ['path' => '/var/www/html/${db}']]]];`);
      writeFileSync(join(siteDir, db), 'active');
      writeFileSync(join(siteDir, dirname(db), 'old.sqlite'), 'obsolete');
      writeFileSync(join(siteDir, files, 'upload.txt'), 'saved');
      const { manifest } = await session.push();
      assert.deepEqual(Object.keys(manifest.files), [
        db, `${files}/upload.txt`, `${config}/system/settings.php`,
      ].sort());
    }
  });

  it('builds TYPO3 download URLs and rejects invalid versions', () => {
    assert.equal(validateTypo3Version(null), '13');
    assert.equal(validateTypo3Version('latest'), '13');
    assert.equal(validateTypo3Version('13.4.40'), '13.4.40');
    assert.equal(typo3DownloadUrl('13'), 'https://get.typo3.org/13/zip');
    assert.equal(typo3DownloadUrl('13.4.40'), 'https://get.typo3.org/13.4.40/zip');
    assert.throws(() => typo3DownloadUrl('../evil'), /Invalid TYPO3 version/);
  });

  it('requests the intl PHP extension and exposes the TYPO3 CLI entrypoint', () => {
    assert.ok(typo3Adapter.phpExtensions.includes('intl'));
    assert.equal(typo3Adapter.cliEntrypoint, 'typo3/sysext/core/bin/typo3');
  });

  it('routes non-PHP paths to /index.php and missing .php files to 404', () => {
    assert.deepEqual(typo3Adapter.getFileNotFoundAction('/typo3'), {
      type: 'internal-redirect',
      uri: '/index.php',
    });
    assert.deepEqual(typo3Adapter.getFileNotFoundAction('/typo3/login'), {
      type: 'internal-redirect',
      uri: '/index.php',
    });
    assert.deepEqual(typo3Adapter.getFileNotFoundAction('/missing.php'), { type: '404' });
  });

  it('ensures generated passwords satisfy TYPO3 13 password policy', () => {
    const fromAlnum = ensureTypo3Password('Abcdef123456');
    assert.ok(fromAlnum.length >= 8);
    assert.match(fromAlnum, /[a-z]/);
    assert.match(fromAlnum, /[A-Z]/);
    assert.match(fromAlnum, /[0-9]/);
    assert.match(fromAlnum, /[^A-Za-z0-9]/);

    const fromShortLower = ensureTypo3Password('abc');
    assert.ok(fromShortLower.length >= 8);
    assert.match(fromShortLower, /[a-z]/);
    assert.match(fromShortLower, /[A-Z]/);
    assert.match(fromShortLower, /[0-9]/);
    assert.match(fromShortLower, /[^A-Za-z0-9]/);

    const alreadyValid = 'Str0ng!Pass';
    assert.equal(ensureTypo3Password(alreadyValid), alreadyValid);
  });

  it('updates TYPO3 sitename via setSiteName blueprint step', async () => {
    const php = await bootPhp({ phpVersion: '8.4' });
    try {
      php.mkdir('/var/www/html/typo3conf/system');
      php.writeFile(
        '/var/www/html/typo3conf/system/settings.php',
        "<?php\nreturn ['SYS' => ['sitename' => 'Old TYPO3']];\n"
      );

      await typo3Adapter.blueprintSteps.setSiteName(
        { name: 'TYPO3 $1 Playground' },
        { php, documentRoot: '/var/www/html' }
      );

      const settings = php.readFileAsText('/var/www/html/typo3conf/system/settings.php');
      assert.match(settings, /TYPO3 \$1 Playground/);
    } finally {
      php.exit();
    }
  });

  it('executes SQL against the configured SQLite database via runSql blueprint step', async () => {
    const php = await bootPhp({ phpVersion: '8.4' });
    try {
      php.mkdir('/var/www/html/typo3conf/system');
      php.writeFile(
        '/var/www/html/typo3conf/system/settings.php',
        "<?php\nreturn ['DB' => ['Connections' => ['Default' => ['driver' => 'pdo_sqlite', 'path' => '/var/www/html/typo3conf/cms-test1234.sqlite']]]];\n"
      );

      await typo3Adapter.blueprintSteps.runSql(
        { sql: "CREATE TABLE pages (uid INTEGER PRIMARY KEY, title TEXT); INSERT INTO pages (uid, title) VALUES (1, 'Home');" },
        { php, documentRoot: '/var/www/html' }
      );

      const res = await php.run({
        code: "<?php $db = new PDO('sqlite:/var/www/html/typo3conf/cms-test1234.sqlite'); echo $db->query('SELECT title FROM pages WHERE uid = 1')->fetchColumn();",
      });
      assert.equal(res.text, 'Home');
    } finally {
      php.exit();
    }
  });

  it('seeds root page, site config, TypoScript, pages, and content via createStarterSite, createPage, and createContent', async () => {
    const php = await bootPhp({ phpVersion: '8.4' });
    try {
      php.mkdir('/var/www/html/typo3conf/system');
      php.writeFile(
        '/var/www/html/typo3conf/system/settings.php',
        "<?php\nreturn ['DB' => ['Connections' => ['Default' => ['driver' => 'pdo_sqlite', 'path' => '/var/www/html/typo3conf/cms-starter.sqlite']]]];\n"
      );

      await php.run({
        code: `<?php
          $db = new PDO('sqlite:/var/www/html/typo3conf/cms-starter.sqlite');
          $db->exec("CREATE TABLE pages (uid INTEGER PRIMARY KEY AUTOINCREMENT, pid INTEGER, tstamp INTEGER, crdate INTEGER, deleted INTEGER, hidden INTEGER, sorting INTEGER, doktype INTEGER, title TEXT, slug TEXT, is_siteroot INTEGER)");
          $db->exec("CREATE TABLE sys_template (uid INTEGER PRIMARY KEY AUTOINCREMENT, pid INTEGER, tstamp INTEGER, crdate INTEGER, deleted INTEGER, hidden INTEGER, title TEXT, root INTEGER, clear INTEGER, config TEXT)");
          $db->exec("CREATE TABLE tt_content (uid INTEGER PRIMARY KEY AUTOINCREMENT, pid INTEGER, tstamp INTEGER, crdate INTEGER, deleted INTEGER, hidden INTEGER, sorting INTEGER, colPos INTEGER, CType TEXT, header TEXT, bodytext TEXT)");
        `,
      });

      const ctx = { php, documentRoot: '/var/www/html', url: 'http://127.0.0.1:8790' };
      await typo3Adapter.blueprintSteps.createStarterSite(
        { title: 'Portfolio', header: 'Welcome', bodytext: 'Hello TYPO3!' },
        ctx
      );
      await typo3Adapter.blueprintSteps.createPage({ title: 'About Us', pid: 1 }, ctx);
      await typo3Adapter.blueprintSteps.createContent(
        { header: 'Second Block', bodytext: 'More content', pid: 1 },
        ctx
      );

      assert.equal(php.fileExists('/var/www/html/typo3conf/sites/main/config.yaml'), true);
      const siteYaml = php.readFileAsText('/var/www/html/typo3conf/sites/main/config.yaml');
      assert.match(siteYaml, /rootPageId:\s*1/);

      const check = await php.run({
        code: `<?php
          $db = new PDO('sqlite:/var/www/html/typo3conf/cms-starter.sqlite');
          echo json_encode([
            'pages' => $db->query('SELECT uid, pid, title, slug, is_siteroot FROM pages ORDER BY uid')->fetchAll(PDO::FETCH_ASSOC),
            'templates' => $db->query('SELECT pid, root FROM sys_template')->fetchAll(PDO::FETCH_ASSOC),
            'content' => $db->query('SELECT pid, header, bodytext FROM tt_content ORDER BY uid')->fetchAll(PDO::FETCH_ASSOC),
          ]);
        `,
      });
      const data = JSON.parse(check.text);
      assert.equal(data.pages.length, 2);
      assert.equal(data.pages[0].title, 'Portfolio');
      assert.equal(Number(data.pages[0].is_siteroot), 1);
      assert.equal(data.pages[1].slug, '/about-us');
      assert.equal(data.templates.length, 1);
      assert.equal(data.content.length, 2);
      assert.equal(data.content[0].header, 'Welcome');
      assert.equal(data.content[1].header, 'Second Block');

      await assert.rejects(
        () => typo3Adapter.blueprintSteps.createStarterSite({ identifier: '../bad' }, ctx),
        /Invalid TYPO3 site identifier/
      );
      await assert.rejects(
        () => typo3Adapter.blueprintSteps.createPage({ title: '' }, ctx),
        /non-empty "title"/
      );
      await assert.rejects(
        () => typo3Adapter.blueprintSteps.createContent({ header: '', bodytext: '' }, ctx),
        /non-empty "header" or "bodytext"/
      );
    } finally {
      php.exit();
    }
  });

  it('activates auto-mounted TYPO3 extensions in PackageStates.php via postMount', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cms-playground-typo3-pm-'));
    const php = await bootPhp({ phpVersion: '8.4' });

    try {
      const extDir = join(root, 'my_ext');
      mkdirSync(extDir);
      writeFileSync(join(extDir, 'ext_emconf.php'), '<?php $EM_CONF[$_EXTKEY] = [];');

      const res = detectTypo3AutoMount(extDir);
      assert.equal(typeof res.postMount, 'function');

      php.mkdir('/var/www/html/typo3conf');
      php.writeFile(
        '/var/www/html/typo3conf/PackageStates.php',
        "<?php\nreturn ['packages' => ['core' => ['packagePath' => 'typo3/sysext/core/']], 'version' => 5];\n"
      );

      await res.postMount({ php, documentRoot: '/var/www/html' });

      const updated = php.readFileAsText('/var/www/html/typo3conf/PackageStates.php');
      assert.match(updated, /'my_ext'/);
      assert.match(updated, /typo3conf\/ext\/my_ext\//);
    } finally {
      php.exit();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('detects TYPO3 extensions via composer.json or ext_emconf.php for --auto-mount', () => {
    const root = mkdtempSync(join(tmpdir(), 'cms-playground-typo3-am-'));

    try {
      const extDir = join(root, 'my-sitepackage');
      mkdirSync(extDir);
      writeFileSync(
        join(extDir, 'composer.json'),
        JSON.stringify({
          name: 'vendor/my-sitepackage',
          type: 'typo3-cms-extension',
          extra: { 'typo3/cms': { 'extension-key': 'my_sitepackage' } },
        })
      );
      const res = detectTypo3AutoMount(extDir);
      assert.equal(res.kind, 'typo3-extension');
      assert.equal(res.slug, 'my_sitepackage');
      assert.equal(res.mounts[0].vfsPath, '/var/www/html/typo3conf/ext/my_sitepackage');

      const emconfDir = join(root, 'legacy_ext');
      mkdirSync(emconfDir);
      writeFileSync(join(emconfDir, 'ext_emconf.php'), '<?php $EM_CONF[$_EXTKEY] = [];');
      const res2 = detectTypo3AutoMount(emconfDir);
      assert.equal(res2.kind, 'typo3-extension');
      assert.equal(res2.slug, 'legacy_ext');
      assert.equal(res2.mounts[0].vfsPath, '/var/www/html/typo3conf/ext/legacy_ext');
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
        $db = new PDO('sqlite:/var/www/html/typo3conf/cms.sqlite');
        $hash = $db->query("SELECT password FROM be_users")->fetchColumn();
        $digest = base64_encode(hash('sha384', $data['password'], true));
        $cost = password_get_info($hash)['options']['cost'] ?? 0;
        echo password_verify($digest, $hash) && $cost >= 10 ? 'yes' : 'no';
        `
      );
      return text === 'yes';
    };
    try {
      php.mkdir('/var/www/html/typo3conf/system');
      php.writeFile(
        '/var/www/html/typo3conf/system/settings.php',
        "<?php return ['DB' => ['Connections' => ['Default' => ['path' => '/var/www/html/typo3conf/cms.sqlite']]]];"
      );
      await runPhpCode(
        php,
        `
        $db = new PDO('sqlite:/var/www/html/typo3conf/cms.sqlite');
        $db->exec("CREATE TABLE be_users (username TEXT, password TEXT, deleted INT)");
        $db->exec("INSERT INTO be_users VALUES ('admin', 'old', 0)");
        `
      );

      const preparedCredentials = { username: 'editor', password: 'stored' };
      assert.deepEqual(
        await typo3Adapter.reconfigurePrepared({ ...options, password: 'new-secret', preparedCredentials }),
        preparedCredentials
      );
      assert.equal(await accepts(ensureTypo3Password('new-secret')), false);

      assert.deepEqual(
        await typo3Adapter.reconfigurePrepared({ ...options, password: 'new-secret', preparedCredentials: null }),
        { username: 'admin', password: ensureTypo3Password('new-secret') }
      );
      assert.equal(await accepts(ensureTypo3Password('new-secret')), true);
    } finally {
      php.exit();
    }
  });
});
