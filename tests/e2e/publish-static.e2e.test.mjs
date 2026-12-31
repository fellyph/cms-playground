// Cross-CMS live end-to-end test for `cms-playground publish-static`.
// Creates a common landing page across all built-in adapters
// and verifies the static export + manifest + URL rewriting + admin exclusion flow.

import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir, runCliProcess } from './helpers.mjs';

/**
 * Starts a minimal zero-PHP static HTTP server pointing at rootDir to verify exported sites work standalone.
 */
async function startStaticFileServer(rootDir) {
  const absRoot = resolve(rootDir);
  const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.woff2': 'font/woff2',
  };

  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    let rel = pathname.replace(/^\/+/, '');
    let candidate = resolve(absRoot, rel || 'index.html');

    if (candidate !== absRoot && !candidate.startsWith(absRoot + sep)) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }

    if (existsSync(candidate) && statSync(candidate).isDirectory()) {
      candidate = join(candidate, 'index.html');
    }

    if (!existsSync(candidate) || !statSync(candidate).isFile()) {
      res.statusCode = 404;
      res.end('Not Found');
      return;
    }

    res.statusCode = 200;
    res.setHeader('content-type', mimeTypes[extname(candidate).toLowerCase()] ?? 'application/octet-stream');
    res.end(readFileSync(candidate));
  });

  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', fail);
      ok();
    });
  });

  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((done) => server.close(() => done())),
  };
}

const COMMON_TITLE = 'CMS on Edge Landing';
const COMMON_HEADING = 'Publish Any CMS to Static Edge';
const COMMON_BODY = 'This common landing page is authored inside the CMS and published to static HTML.';
const COMMON_CSS = 'body { font-family: system-ui, sans-serif; color: #111; }\n';

const COMMON_LANDING_HTML = [
  '<section class="cms-edge-landing">',
  `<h1>${COMMON_HEADING}</h1>`,
  `<p>${COMMON_BODY}</p>`,
  '<link rel="stylesheet" href="/landing-theme.css">',
  '</section>',
].join('\n');

const CMS_CASES = [
  {
    name: 'laravel',
    label: 'Laravel',
    flag: '--laravel',
    forbiddenOutputs: ['.env', 'database/database.sqlite', 'vendor/autoload.php'],
    blueprint: {
      steps: [
        { step: 'writeFile', path: 'public/landing-theme.css', data: COMMON_CSS },
        {
          step: 'writeFile',
          path: 'resources/views/welcome.blade.php',
          data: `<!doctype html><title>${COMMON_TITLE}</title><main>${COMMON_LANDING_HTML}</main>`,
        },
      ],
    },
  },
  {
    name: 'wp',
    label: 'WordPress',
    flag: '--wp',
    forbiddenOutputs: ['wp-admin/index.html', 'wp-login.php', 'wp-json/index.html'],
    blueprint: {
      steps: [
        { step: 'setSiteOption', option: 'blogname', value: COMMON_TITLE },
        { step: 'writeFile', path: 'landing-theme.css', data: COMMON_CSS },
        {
          step: 'writeFile',
          path: 'wp-content/mu-plugins/landing-theme.php',
          data: `<?php
add_action('wp_enqueue_scripts', function () {
  wp_enqueue_style('landing-theme', home_url('/landing-theme.css'), [], '1.0');
});
`,
        },
        {
          step: 'runPHP',
          code: `
            require_once '/var/www/html/wp-load.php';
            $pageId = wp_insert_post([
              'post_title'   => ${JSON.stringify(COMMON_TITLE)},
              'post_content' => ${JSON.stringify(COMMON_LANDING_HTML)},
              'post_status'  => 'publish',
              'post_type'    => 'page',
            ]);
            if (is_wp_error($pageId)) {
              throw new RuntimeException($pageId->get_error_message());
            }
            update_option('show_on_front', 'page');
            update_option('page_on_front', $pageId);
          `,
        },
      ],
    },
  },
  {
    name: 'joomla',
    label: 'Joomla',
    flag: '--joomla',
    forbiddenOutputs: ['administrator/index.html', 'api/index.html'],
    blueprint: {
      steps: [
        { step: 'setGlobalConfig', values: { sitename: COMMON_TITLE } },
        { step: 'writeFile', path: 'landing-theme.css', data: COMMON_CSS },
        {
          step: 'runPHP',
          code: `
            $db = new PDO('sqlite:/var/www/html/data/joomla.sqlite');
            $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
            $count = (int) $db->query('SELECT COUNT(*) FROM jos_content')->fetchColumn();
            if ($count > 0) {
              $id = (int) $db->query('SELECT id FROM jos_content ORDER BY id ASC LIMIT 1')->fetchColumn();
              $stmt = $db->prepare('UPDATE jos_content SET title = ?, introtext = ?, state = 1, featured = 1 WHERE id = ?');
              $stmt->execute([${JSON.stringify(COMMON_TITLE)}, ${JSON.stringify(COMMON_LANDING_HTML)}, $id]);
              $db->exec('INSERT OR IGNORE INTO jos_content_frontpage (content_id, ordering) VALUES (' . $id . ', 1)');
            } else {
              $catId = (int) $db->query("SELECT id FROM jos_categories WHERE extension = 'com_content' ORDER BY id ASC LIMIT 1")->fetchColumn();
              $now = gmdate('Y-m-d H:i:s');
              $stmt = $db->prepare(
                "INSERT INTO jos_content (asset_id, title, alias, introtext, fulltext, state, catid, created, created_by, modified, publish_up, images, urls, attribs, version, ordering, metakey, metadesc, access, hits, metadata, featured, language)
                 VALUES (0, ?, 'cms-on-edge-landing', ?, '', 1, ?, ?, 42, ?, ?, '{}', '{}', '{}', 1, 1, '', '', 1, 0, '{}', 1, '*')"
              );
              $stmt->execute([${JSON.stringify(COMMON_TITLE)}, ${JSON.stringify(COMMON_LANDING_HTML)}, $catId ?: 2, $now, $now, $now]);
              $id = (int) $db->lastInsertId();
              $db->exec('INSERT OR IGNORE INTO jos_content_frontpage (content_id, ordering) VALUES (' . $id . ', 1)');
            }
          `,
        },
      ],
    },
  },
  {
    name: 'drupal',
    label: 'Drupal',
    flag: '--drupal',
    forbiddenOutputs: ['user/login/index.html', 'admin/index.html'],
    blueprint: {
      steps: [
        { step: 'setSiteName', name: COMMON_TITLE },
        { step: 'writeFile', path: 'landing-theme.css', data: COMMON_CSS },
        { step: 'enableModule', module: 'node' },
        {
          step: 'runPHP',
          code: `
            $root = '/var/www/html';
            chdir($root);
            $autoloader = require $root . '/autoload.php';
            $request = Symfony\\Component\\HttpFoundation\\Request::create('/');
            $kernel = Drupal\\Core\\DrupalKernel::createFromRequest($request, $autoloader, 'prod');
            $kernel->boot();
            $kernel->preHandle($request);

            if (!Drupal\\node\\Entity\\NodeType::load('page')) {
              Drupal\\node\\Entity\\NodeType::create(['type' => 'page', 'name' => 'Basic page'])->save();
            }
            if (!Drupal\\field\\Entity\\FieldStorageConfig::loadByName('node', 'body')) {
              Drupal\\field\\Entity\\FieldStorageConfig::create([
                'field_name' => 'body',
                'entity_type' => 'node',
                'type' => 'text_with_summary',
              ])->save();
            }
            if (!Drupal\\field\\Entity\\FieldConfig::loadByName('node', 'page', 'body')) {
              Drupal\\field\\Entity\\FieldConfig::create([
                'field_name' => 'body',
                'entity_type' => 'node',
                'bundle' => 'page',
                'label' => 'Body',
              ])->save();
              Drupal::service('entity_display.repository')
                ->getViewDisplay('node', 'page', 'full')
                ->setComponent('body', ['type' => 'text_default'])
                ->save();
            }

            if (!Drupal\\filter\\Entity\\FilterFormat::load('full_html')) {
              Drupal\\filter\\Entity\\FilterFormat::create([
                'format' => 'full_html',
                'name' => 'Full HTML',
              ])->save();
            }

            $node = Drupal\\node\\Entity\\Node::create([
              'type' => 'page',
              'title' => ${JSON.stringify(COMMON_TITLE)},
              'body' => [
                'value' => ${JSON.stringify(COMMON_LANDING_HTML)},
                'format' => 'full_html',
              ],
              'status' => 1,
            ]);
            $node->save();

            Drupal::configFactory()->getEditable('system.site')
              ->set('page.front', '/node/' . $node->id())
              ->save();
            drupal_flush_all_caches();
          `,
        },
      ],
    },
  },
  {
    name: 'typo3',
    label: 'TYPO3',
    flag: '--typo3',
    forbiddenOutputs: ['typo3/index.html'],
    blueprint: {
      steps: [
        { step: 'setSiteName', name: COMMON_TITLE },
        { step: 'writeFile', path: 'landing-theme.css', data: COMMON_CSS },
        {
          step: 'writeFile',
          path: 'typo3conf/sites/main/config.yaml',
          data: `rootPageId: 1
base: /
languages:
  - title: English
    enabled: true
    languageId: 0
    base: /
    locale: en_US.UTF-8
    navigationTitle: English
    flag: us
`,
        },
        {
          step: 'runPHP',
          code: `
            $root = '/var/www/html';
            $settingsFile = file_exists($root . '/config/system/settings.php')
              ? $root . '/config/system/settings.php'
              : $root . '/typo3conf/system/settings.php';
            $settings = require $settingsFile;
            $dbPath = $settings['DB']['Connections']['Default']['path'];
            $db = new PDO('sqlite:' . $dbPath);
            $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);

            $pageCount = (int) $db->query('SELECT COUNT(*) FROM pages WHERE uid = 1')->fetchColumn();
            if ($pageCount === 0) {
              $stmt = $db->prepare(
                "INSERT INTO pages (uid, pid, title, slug, doktype, is_siteroot, hidden, deleted, tstamp, crdate, sorting)
                 VALUES (1, 0, ?, '/', 1, 1, 0, 0, ?, ?, 256)"
              );
              $now = time();
              $stmt->execute([${JSON.stringify(COMMON_TITLE)}, $now, $now]);
            } else {
              $db->prepare("UPDATE pages SET title = ?, slug = '/', is_siteroot = 1, hidden = 0, deleted = 0 WHERE uid = 1")
                ->execute([${JSON.stringify(COMMON_TITLE)}]);
            }

            $tsConfig = implode("\\n", [
              'page = PAGE',
              'page.typeNum = 0',
              'page.includeCSS.landing = /landing-theme.css',
              'page.10 = TEXT',
              'page.10.value (',
              ${JSON.stringify(COMMON_LANDING_HTML)},
              ')',
            ]);

            $existing = (int) $db->query('SELECT COUNT(*) FROM sys_template WHERE pid = 1')->fetchColumn();
            if ($existing > 0) {
              $stmt = $db->prepare('UPDATE sys_template SET title = ?, config = ?, root = 1, clear = 3, hidden = 0, deleted = 0 WHERE pid = 1');
              $stmt->execute([${JSON.stringify(COMMON_TITLE)}, $tsConfig]);
            } else {
              $stmt = $db->prepare('INSERT INTO sys_template (pid, title, root, clear, config, hidden, deleted) VALUES (1, ?, 1, 3, ?, 0, 0)');
              $stmt->execute([${JSON.stringify(COMMON_TITLE)}, $tsConfig]);
            }

            // Clear TYPO3 frontend caches so updated TypoScript and site config render immediately.
            foreach ([$root . '/var/cache', $root . '/typo3temp/var/cache'] as $cacheDir) {
              if (is_dir($cacheDir)) {
                $it = new RecursiveIteratorIterator(
                  new RecursiveDirectoryIterator($cacheDir, RecursiveDirectoryIterator::SKIP_DOTS),
                  RecursiveIteratorIterator::CHILD_FIRST
                );
                foreach ($it as $item) {
                  $item->isDir() ? @rmdir($item->getPathname()) : @unlink($item->getPathname());
                }
              }
            }
          `,
        },
      ],
    },
  },
  {
    name: 'kirby',
    label: 'Kirby',
    flag: '--kirby',
    forbiddenOutputs: ['panel/index.html', 'api/index.html'],
    blueprint: {
      steps: [
        { step: 'setSiteTitle', title: COMMON_TITLE },
        { step: 'writeFile', path: 'landing-theme.css', data: COMMON_CSS },
        {
          step: 'writeFile',
          path: 'site/templates/home.php',
          data: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title><?= esc($site->title()) ?></title>
  <link rel="stylesheet" href="/landing-theme.css">
</head>
<body>
  <main>
    <section class="cms-edge-landing">
      <h1><?= esc($page->headline()->or(${JSON.stringify(COMMON_HEADING)})) ?></h1>
      <p><?= esc($page->subheadline()->or(${JSON.stringify(COMMON_BODY)})) ?></p>
    </section>
  </main>
</body>
</html>
`,
        },
        {
          step: 'writeFile',
          path: 'content/home/home.txt',
          data: `Title: ${COMMON_TITLE}\n\n----\n\nHeadline: ${COMMON_HEADING}\n\n----\n\nSubheadline: ${COMMON_BODY}\n`,
        },
      ],
    },
  },
];

describe('Cross-CMS publish-static live E2E', () => {
  for (const cms of CMS_CASES) {
    it(`creates a common landing page and publishes static output for ${cms.label} (${cms.flag})`, async () => {
      const tmp = createTempDir(`e2e-publish-${cms.name}-`);
      try {
        const bpPath = join(tmp.dir, 'blueprint.json');
        const outDir = join(tmp.dir, 'dist');
        writeFileSync(bpPath, JSON.stringify(cms.blueprint, null, 2));

        const res = await runCliProcess(
          [
            'publish-static',
            cms.flag,
            `--blueprint=${bpPath}`,
            `--output=${outDir}`,
            '--clean',
            '--max-pages=15',
          ],
          { timeoutMs: 220_000 }
        );

        assert.equal(res.exitCode, 0, `${cms.label} publish-static failed:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);

        const indexPath = join(outDir, 'index.html');
        const manifestPath = join(outDir, '.cms-playground-manifest.json');
        const cssPath = join(outDir, 'landing-theme.css');

        assert.equal(existsSync(indexPath), true, `${cms.label}: missing index.html`);
        assert.equal(existsSync(manifestPath), true, `${cms.label}: missing manifest`);
        assert.equal(existsSync(cssPath), true, `${cms.label}: missing landing-theme.css asset`);

        const indexHtml = readFileSync(indexPath, 'utf8');
        assert.ok(indexHtml.includes(COMMON_TITLE), `${cms.label}: index.html missing site title "${COMMON_TITLE}"`);
        assert.ok(indexHtml.includes(COMMON_HEADING), `${cms.label}: index.html missing heading "${COMMON_HEADING}"`);
        assert.ok(indexHtml.includes(COMMON_BODY), `${cms.label}: index.html missing body "${COMMON_BODY}"`);
        assert.equal(
          indexHtml.includes('http://127.0.0.1:8790'),
          false,
          `${cms.label}: index.html still contains raw localhost origin`
        );

        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        assert.equal(manifest.schemaVersion, 1);
        assert.equal(manifest.cms.name, cms.name);
        assert.equal(manifest.urlMode, 'relative');
        assert.ok(manifest.stats.pages >= 1, `${cms.label}: expected >= 1 page`);
        assert.ok(manifest.stats.assets >= 1, `${cms.label}: expected >= 1 asset`);
        assert.ok(manifest.files['index.html']?.sha256?.length === 64);
        assert.ok(manifest.files['landing-theme.css']?.sha256?.length === 64);

        for (const forbidden of cms.forbiddenOutputs) {
          assert.equal(
            existsSync(join(outDir, forbidden)),
            false,
            `${cms.label}: admin/internal path "${forbidden}" should not be exported`
          );
        }

        // Serve the exported dist/ from a zero-PHP static HTTP server and verify / + landing-theme.css return 200.
        const staticServer = await startStaticFileServer(outDir);
        try {
          const homeRes = await fetch(`${staticServer.url}/`);
          assert.equal(homeRes.status, 200, `${cms.label}: static server failed to serve /`);
          const servedHtml = await homeRes.text();
          assert.ok(servedHtml.includes(COMMON_HEADING));

          const cssRes = await fetch(`${staticServer.url}/landing-theme.css`);
          assert.equal(cssRes.status, 200, `${cms.label}: static server failed to serve /landing-theme.css`);
          assert.ok((await cssRes.text()).includes('font-family'));
        } finally {
          await staticServer.close();
        }
      } finally {
        tmp.cleanup();
      }
    });
  }
});
