import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  MANIFEST_FILENAME,
  buildManifest,
  computeManifestDiff,
  crawlSite,
  exportStaticSite,
  getPublisher,
  listPublishers,
  normalizeBaseUrl,
  publishStatic,
  registerPublisher,
  resolveOutputCollisions,
  rewriteCss,
  rewriteHtml,
  rewriteXml,
  startPlayground,
} from '../src/index.js';

describe('@cms-playground/core static publishing', () => {
  it('rewrites HTML, CSS, and XML URLs in relative mode and base-url mode', () => {
    const sourceToOutput = new Map([
      ['/', 'index.html'],
      ['/about', 'about/index.html'],
      ['/blog/post', 'blog/post/index.html'],
      ['/assets/app.css', 'assets/app.css'],
      ['/assets/logo.png', 'assets/logo.png'],
      ['/assets/hero-2x.png', 'assets/hero-2x.png'],
      ['/assets/font.woff2', 'assets/font.woff2'],
    ]);

    const html = [
      '<link rel="stylesheet" href="http://127.0.0.1:8790/assets/app.css?v=1">',
      '<a href="/">Home</a>',
      '<a href="/about#team">About</a>',
      '<a href="https://external.example.com/docs">External</a>',
      '<a href="mailto:test@example.com">Mail</a>',
      '<img src="/assets/logo.png" srcset="/assets/logo.png 1x, http://127.0.0.1:8790/assets/hero-2x.png 2x">',
      '<div style="background: url(\'/assets/logo.png\')"></div>',
      '<form action="/wp-comments-post.php"></form>',
      '<form method="get" action="http://127.0.0.1:8790/"></form>',
      '<form action="http://127.0.0.1:8790/contact" method="post"></form>',
      '<form method="get" action="https://search.example.com/"></form>',
    ].join('\n');

    const relativeOut = rewriteHtml(html, {
      currentOutputPath: 'blog/post/index.html',
      currentSourceUrl: 'http://127.0.0.1:8790/blog/post',
      siteOrigin: 'http://127.0.0.1:8790',
      urlMode: 'relative',
      sourceToOutput,
    });

    assert.ok(relativeOut.includes('href="../../assets/app.css"'));
    assert.ok(relativeOut.includes('href="../../index.html"'));
    assert.ok(relativeOut.includes('href="../../about/index.html#team"'));
    assert.ok(relativeOut.includes('href="https://external.example.com/docs"'));
    assert.ok(relativeOut.includes('href="mailto:test@example.com"'));
    assert.ok(relativeOut.includes('src="../../assets/logo.png"'));
    assert.ok(relativeOut.includes('srcset="../../assets/logo.png 1x, ../../assets/hero-2x.png 2x"'));
    assert.ok(relativeOut.includes("url('../../assets/logo.png')"));
    assert.ok(relativeOut.includes('action="/wp-comments-post.php"'));
    assert.ok(relativeOut.includes('action="../../index.html"'));
    assert.ok(relativeOut.includes('action="http://127.0.0.1:8790/contact"'));
    assert.ok(relativeOut.includes('action="https://search.example.com/"'));

    const baseUrlOut = rewriteHtml(html, {
      currentOutputPath: 'blog/post/index.html',
      currentSourceUrl: 'http://127.0.0.1:8790/blog/post',
      siteOrigin: 'http://127.0.0.1:8790',
      urlMode: 'base-url',
      baseUrl: normalizeBaseUrl('https://example.com/docs/'),
      sourceToOutput,
    });

    assert.ok(baseUrlOut.includes('href="https://example.com/docs/assets/app.css"'));
    assert.ok(baseUrlOut.includes('href="https://example.com/docs/"'));
    assert.ok(baseUrlOut.includes('href="https://example.com/docs/about/#team"'));
    assert.ok(baseUrlOut.includes('action="https://example.com/docs/"'));

    const cssOut = rewriteCss('body { background: url("/assets/logo.png"); } @import "/assets/app.css";', {
      currentOutputPath: 'assets/theme.css',
      currentSourceUrl: 'http://127.0.0.1:8790/assets/theme.css',
      siteOrigin: 'http://127.0.0.1:8790',
      urlMode: 'relative',
      sourceToOutput,
    });
    assert.ok(cssOut.includes('url("logo.png")'));
    assert.ok(cssOut.includes('@import "app.css"'));

    const xmlOut = rewriteXml('<urlset><url><loc>http://127.0.0.1:8790/about</loc></url></urlset>', {
      currentOutputPath: 'sitemap.xml',
      currentSourceUrl: 'http://127.0.0.1:8790/sitemap.xml',
      siteOrigin: 'http://127.0.0.1:8790',
      urlMode: 'base-url',
      baseUrl: normalizeBaseUrl('https://example.com'),
      sourceToOutput,
    });
    assert.ok(xmlOut.includes('<loc>https://example.com/about/</loc>'));
  });

  it('rewrites GET form actions only when their destinations were exported', async () => {
    const siteUrl = 'https://cms.example';
    const html = [
      `<form action="${siteUrl}/"></form>`,
      `<form method="get" action="${siteUrl}/search"><input name="q"></form>`,
      `<form method="post" action="${siteUrl}/"></form>`,
      `<form method="dialog" action="${siteUrl}/"></form>`,
    ].join('\n');
    const dispatch = async ({ url }) => ({
      status: url === '/' || url === '/search' ? 200 : 404,
      headers: { 'content-type': 'text/html' },
      body: Buffer.from(url === '/' ? html : '<p>Result</p>'),
    });

    for (const baseUrl of [null, 'https://cdn.example/docs']) {
      const { files } = await exportStaticSite({ siteUrl, baseUrl, dispatch });
      assert.equal(files.has('search/index.html'), false);
      const home = new TextDecoder().decode(files.get('index.html').body);
      const homepage = baseUrl ? `${baseUrl}/` : 'index.html';
      assert.ok(home.includes(`<form action="${homepage}">`));
      assert.ok(home.includes(`<form method="get" action="${siteUrl}/search">`));
      assert.ok(home.includes(`<form method="post" action="${siteUrl}/">`));
      assert.ok(home.includes(`<form method="dialog" action="${siteUrl}/">`));
    }
  });

  it('computes content-addressed manifests and incremental diffs', () => {
    const enc = (s) => new TextEncoder().encode(s);
    const prev = buildManifest({
      files: new Map([
        ['index.html', { body: enc('<h1>v1</h1>'), contentType: 'text/html', sourcePath: '/', isHtml: true }],
        ['about/index.html', { body: enc('<h1>About</h1>'), contentType: 'text/html', sourcePath: '/about', isHtml: true }],
        ['old/index.html', { body: enc('<h1>Old</h1>'), contentType: 'text/html', sourcePath: '/old', isHtml: true }],
      ]),
      cms: { name: 'test', version: '1.0', phpVersion: '8.4' },
    });

    const next = buildManifest({
      files: new Map([
        ['index.html', { body: enc('<h1>v2</h1>'), contentType: 'text/html', sourcePath: '/', isHtml: true }],
        ['about/index.html', { body: enc('<h1>About</h1>'), contentType: 'text/html', sourcePath: '/about', isHtml: true }],
        ['new/index.html', { body: enc('<h1>New</h1>'), contentType: 'text/html', sourcePath: '/new', isHtml: true }],
      ]),
      cms: { name: 'test', version: '1.0', phpVersion: '8.4' },
    });

    const diff = computeManifestDiff(prev, next);
    assert.deepEqual(diff, {
      added: ['new/index.html'],
      modified: ['index.html'],
      deleted: ['old/index.html'],
      unchanged: ['about/index.html'],
    });
  });

  it('crawls HTML, CSS, sitemaps, redirects, and respects exclusions and maxPages', async () => {
    const enc = (s) => new TextEncoder().encode(s);
    const routes = new Map([
      [
        '/',
        {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: enc('<link rel="stylesheet" href="/css/site.css"><a href="/about">About</a><a href="/old">Old</a><a href="/admin/">Admin</a>'),
        },
      ],
      [
        '/about',
        {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: enc('<h1>About</h1>'),
        },
      ],
      [
        '/old',
        {
          status: 301,
          headers: { location: '/about' },
          body: enc(''),
        },
      ],
      [
        '/css/site.css',
        {
          status: 200,
          headers: { 'content-type': 'text/css' },
          body: enc('body { background: url("../img/bg.png"); }'),
        },
      ],
      [
        '/img/bg.png',
        {
          status: 200,
          headers: { 'content-type': 'image/png' },
          body: new Uint8Array([137, 80, 78, 71]),
        },
      ],
      [
        '/admin/',
        {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: enc('<h1>Secret Admin</h1>'),
        },
      ],
    ]);

    const dispatch = async ({ url }) => {
      const pathname = new URL(url, 'http://127.0.0.1:8790').pathname;
      return routes.get(pathname) ?? { status: 404, headers: { 'content-type': 'text/plain' }, body: enc('Not found') };
    };

    const result = await crawlSite({
      dispatch,
      siteUrl: 'http://127.0.0.1:8790',
      seeds: ['/'],
      exclude: ['/admin'],
      maxPages: 10,
    });

    assert.ok(result.files.has('index.html'));
    assert.ok(result.files.has('about/index.html'));
    assert.ok(result.files.has('old/index.html'));
    assert.ok(result.files.has('css/site.css'));
    assert.ok(result.files.has('img/bg.png'));
    assert.equal(result.files.has('admin/index.html'), false);
    assert.equal(result.errors.length, 0);
  });

  it('registers custom publishers alongside built-in local publisher', () => {
    assert.ok(getPublisher('local'));
    assert.ok(listPublishers().some((p) => p.name === 'local'));

    const custom = {
      name: 'mock-edge',
      label: 'Mock Edge',
      async publish({ files, manifest }) {
        return {
          target: 'mock-edge',
          url: 'https://mock.edge.example',
          filesWritten: files.size,
          bytes: manifest.stats.totalBytes,
        };
      },
    };
    registerPublisher(custom);
    assert.equal(getPublisher('mock-edge'), custom);
  });

  const testAdapter = {
    name: 'test-static-php',
    label: 'Test Static PHP',
    defaultPhp: '8.4',
    supportedPhp: ['8.4'],
    defaultVersion: '1.0',
    adminPath: '/admin/',
    async resolveBundle() {
      return { version: '1.0' };
    },
    async configure({ php, documentRoot, url }) {
      php.mkdir(`${documentRoot}/assets`);
      php.writeFile(`${documentRoot}/assets/style.css`, 'body { color: #111; }');
      php.writeFile(
        `${documentRoot}/index.php`,
        `<?php
        $path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
        if ($path === '/about' || $path === '/about/') {
            header('Content-Type: text/html; charset=utf-8');
            echo '<!doctype html><html><head><link rel="stylesheet" href="${url}/assets/style.css"></head><body><h1>About</h1><a href="/">Home</a></body></html>';
            return;
        }
        if (str_starts_with($path, '/admin')) {
            header('Content-Type: text/html; charset=utf-8');
            echo '<h1>Admin Area</h1>';
            return;
        }
        header('Content-Type: text/html; charset=utf-8');
        echo '<!doctype html><html><head><link rel="stylesheet" href="/assets/style.css"></head><body><h1>Home</h1><a href="/about">About</a><a href="/admin/">Admin</a></body></html>';
        `
      );
    },
    getFileNotFoundAction() {
      return { type: 'internal-redirect', uri: '/index.php' };
    },
  };

  it('matches local exports and errors across POST /__publish, overrides and publishStatic()', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'cms-pg-local-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const options = { adapter: testAdapter, quiet: true };
    const headless = await publishStatic({ ...options, outputDir: join(root, 'headless') });
    assert.deepEqual(headless.manifest.cms, { name: testAdapter.name, version: '1.0', phpVersion: '8.4' });
    const liveDir = join(root, 'live');
    const live = await startPlayground({ ...options, port: 0, publishStatic: liveDir });
    t.after(() => live.close());
    writeFileSync(liveDir, 'occupied');
    await assert.rejects(publishStatic({ ...options, outputDir: liveDir }), /EEXIST|ENOTDIR|EPERM/);
    const blocked = await fetch(live.publishUrl, { method: 'POST' });
    assert.equal(blocked.status, 500);
    assert.match(await blocked.text(), /EEXIST|ENOTDIR|EPERM/);
    assert.equal(readFileSync(liveDir, 'utf8'), 'occupied');
    rmSync(liveDir);

    const response = await fetch(live.publishUrl, { method: 'POST' });
    assert.equal(response.status, 200);
    const summary = await response.json();
    assert.equal(summary.target, 'local');
    assert.equal(summary.totalBytes, headless.bytes);
    assert.equal(summary.filesWritten, headless.filesWritten);
    assert.equal(summary.outputDir, liveDir);
    assert.ok(!('manifest' in summary));
    for (const path of Object.keys(headless.manifest.files)) {
      assert.deepEqual(readFileSync(join(liveDir, path)), readFileSync(join(headless.outputDir, path)));
    }

    const overrides = { baseUrl: 'https://example.test', exclude: ['/about'], writeManifest: false };
    const copy = await live.publish({ ...overrides, outputDir: join(root, 'copy') });
    const direct = await publishStatic({ ...options, ...overrides, outputDir: join(root, 'direct') });
    assert.equal(copy.pages, 1);
    assert.equal(copy.pages, direct.pages);
    assert.equal(copy.totalBytes, direct.bytes);
    for (const result of [copy, direct]) {
      assert.equal(existsSync(join(result.outputDir, MANIFEST_FILENAME)), false);
      assert.ok(readFileSync(join(result.outputDir, 'index.html'), 'utf8').includes('https://example.test/assets/style.css'));
    }
    const invalid = { target: 'missing-publisher' };
    await assert.rejects(live.publish(invalid), { code: 'invalid_option' });
    await assert.rejects(publishStatic({ ...options, ...invalid }), { code: 'invalid_option' });
  });

  it('forwards the same remote options and recovers after provider failures', async (t) => {
    const calls = [];
    let fail = true;
    const target = 'test-remote';
    registerPublisher({
      name: target,
      async publish({ files, manifest, options }) {
        calls.push({ options, home: files.get('index.html').body });
        if (fail) throw new Error('Remote unavailable');
        return {
          target, filesWritten: files.size, bytes: manifest.stats.totalBytes,
          url: 'https://live.example', versionUrl: 'https://preview.example',
          spaceId: 'site', versionId: 'v1', dryRun: options.dryRun,
        };
      },
    });
    const config = { target, team: 'demo', space: 'test', branch: 'preview', dryRun: true, token: 'private-token' };
    const site = mkdtempSync(join(tmpdir(), 'cms-pg-publish-'));
    t.after(() => rmSync(site, { recursive: true, force: true }));
    const options = { adapter: testAdapter, quiet: true };
    const live = await startPlayground({ ...options, port: 0, publishStatic: config });
    t.after(() => live.close());
    const post = () => fetch(live.publishUrl, { method: 'POST' });
    const error = await post();
    assert.equal(error.status, 500);
    assert.match(await error.text(), /Remote unavailable/);
    await assert.rejects(publishStatic({ ...options, site, ...config }), /Remote unavailable/);
    assert.equal(existsSync(join(site, '.cms-playground.lock')), false);
    assert.ok(existsSync(join(site, 'index.php')));
    assert.deepEqual(calls[0], calls[1]);

    fail = false;
    const response = await post();
    assert.equal(response.status, 200);
    const summary = await response.json();
    const direct = await publishStatic({ ...options, ...config });
    assert.deepEqual(calls[2], calls[3]);
    assert.equal(calls[2].options.outputDir, './dist');
    assert.equal(calls[2].options.writeManifest, true);
    assert.equal(calls[2].options.token, config.token);
    assert.equal(calls[2].options.branch, config.branch);
    for (const key of ['target', 'url', 'versionUrl', 'versionId', 'spaceId', 'dryRun', 'pages', 'assets', 'filesWritten', 'filesDeleted']) {
      assert.equal(summary[key], direct[key], key);
    }
    assert.equal(summary.versionId, 'v1');
    assert.equal(summary.totalBytes, direct.bytes);
    const status = await (await fetch(live.publishUrl)).json();
    assert.deepEqual(status.lastPublish, summary);
    assert.equal(status.inProgress, false);
    assert.ok(!JSON.stringify(status).includes(config.token));
    const outputDir = join(site, 'local');
    const inherited = await live.publish({ target: undefined, outputDir, branch: 'other', dryRun: false });
    assert.equal(inherited.target, target);
    assert.equal(existsSync(outputDir), false);
    assert.equal(calls.at(-1).options.branch, 'other');
    assert.equal(calls.at(-1).options.dryRun, false);
    assert.equal(calls.at(-1).options.team, config.team);
    const local = await live.publish({ target: 'local', outputDir });
    assert.equal(local.target, 'local');
    assert.ok(existsSync(join(outputDir, 'index.html')));
  });

  it('exports a live PHP-WASM site headlessly with publishStatic() and via startPlayground POST /__publish', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'cms-pg-static-'));
    const headlessOut = join(workDir, 'headless-dist');
    const liveOut = join(workDir, 'live-dist');

    try {
      // 1. Headless publishStatic()
      const result = await publishStatic({
        adapter: testAdapter,
        outputDir: headlessOut,
        quiet: true,
      });

      assert.equal(result.target, 'local');
      assert.equal(result.pages, 2);
      assert.equal(result.assets, 1);
      assert.ok(existsSync(join(headlessOut, 'index.html')));
      assert.ok(existsSync(join(headlessOut, 'about/index.html')));
      assert.ok(existsSync(join(headlessOut, 'assets/style.css')));
      assert.ok(existsSync(join(headlessOut, MANIFEST_FILENAME)));
      assert.equal(existsSync(join(headlessOut, 'admin/index.html')), false);

      const aboutHtml = readFileSync(join(headlessOut, 'about/index.html'), 'utf8');
      assert.ok(aboutHtml.includes('href="../assets/style.css"'));
      assert.ok(aboutHtml.includes('href="../index.html"'));

      // 2. Live startPlayground() with publishStatic enabled -> GET & POST /__publish
      const instance = await startPlayground({
        adapter: testAdapter,
        port: 0,
        quiet: true,
        publishStatic: {
          outputDir: liveOut,
          baseUrl: 'https://edge.example.com',
        },
      });

      try {
        assert.equal(instance.publishUrl, `${instance.url}/__publish`);

        const statusBefore = await fetch(instance.publishUrl);
        assert.equal(statusBefore.status, 200);
        const beforeJson = await statusBefore.json();
        assert.equal(beforeJson.enabled, true);
        assert.equal(beforeJson.lastPublish, null);

        const trigger = await fetch(instance.publishUrl, { method: 'POST' });
        assert.equal(trigger.status, 200);
        const triggerJson = await trigger.json();
        assert.equal(triggerJson.ok, true);
        assert.equal(triggerJson.pages, 2);
        assert.equal(triggerJson.assets, 1);

        const liveHomeHtml = readFileSync(join(liveOut, 'index.html'), 'utf8');
        assert.ok(liveHomeHtml.includes('href="https://edge.example.com/assets/style.css"'));
        assert.ok(liveHomeHtml.includes('href="https://edge.example.com/about/"'));
      } finally {
        await instance.close();
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('handles <base href>, &amp; entities, importmap, lazy-load/OG attributes, collisions, pagination, 404.html, and _redirects', async () => {
    const enc = (s) => new TextEncoder().encode(s);

    // 1. <base href>, importmap, data-src/data-srcset, xlink:href, og:image rewriting
    const sourceToOutput = new Map([
      ['/', 'index.html'],
      ['/blog?page=2', 'blog/page-2/index.html'],
      ['/media/app.mjs', 'media/app.mjs'],
      ['/img/lazy.jpg', 'img/lazy.jpg'],
      ['/img/og.png', 'img/og.png'],
      ['/img/icons.svg', 'img/icons.svg'],
    ]);

    const richHtml = [
      '<base href="http://127.0.0.1:8790/">',
      '<meta property="og:image" content="/img/og.png">',
      '<script type="importmap">{"imports":{"app":"/media/app.mjs"}}</script>',
      '<a href="/blog?page=2&amp;utm_source=rss">Page 2</a>',
      '<img data-src="/img/lazy.jpg" data-srcset="/img/lazy.jpg 1x">',
      '<svg><use xlink:href="/img/icons.svg#star"></use></svg>',
    ].join('\n');

    const relHtml = rewriteHtml(richHtml, {
      currentOutputPath: 'blog/page-2/index.html',
      currentSourceUrl: 'http://127.0.0.1:8790/blog?page=2',
      siteOrigin: 'http://127.0.0.1:8790',
      urlMode: 'relative',
      sourceToOutput,
    });

    assert.equal(relHtml.includes('<base '), false);
    assert.ok(relHtml.includes('content="../../img/og.png"'));
    assert.ok(relHtml.includes('"app":"../../media/app.mjs"'));
    assert.ok(relHtml.includes('href="index.html"'));
    assert.ok(relHtml.includes('data-src="../../img/lazy.jpg"'));
    assert.ok(relHtml.includes('data-srcset="../../img/lazy.jpg 1x"'));
    assert.ok(relHtml.includes('xlink:href="../../img/icons.svg#star"'));

    const baseHtml = rewriteHtml(richHtml, {
      currentOutputPath: 'index.html',
      currentSourceUrl: 'http://127.0.0.1:8790/',
      siteOrigin: 'http://127.0.0.1:8790',
      urlMode: 'base-url',
      baseUrl: normalizeBaseUrl('https://edge.example.com'),
      sourceToOutput,
    });
    assert.ok(baseHtml.includes('<base href="https://edge.example.com/">'));
    assert.ok(baseHtml.includes('href="https://edge.example.com/blog/page-2/"'));

    // 2. General collision resolver: "docs" (file) vs "docs/guide/index.html"
    const collidingFiles = new Map([
      ['docs', { body: enc('<rss/>'), contentType: 'application/rss+xml', sourcePath: '/docs', isHtml: false }],
      ['docs/guide/index.html', { body: enc('<h1>Guide</h1>'), contentType: 'text/html', sourcePath: '/docs/guide', isHtml: true }],
    ]);
    const collidingMap = new Map([
      ['/docs', 'docs'],
      ['/docs/guide', 'docs/guide/index.html'],
    ]);
    resolveOutputCollisions(collidingFiles, collidingMap);
    assert.equal(collidingFiles.has('docs'), false);
    assert.equal(collidingFiles.has('docs/index.xml'), true);
    assert.equal(collidingMap.get('/docs'), 'docs/index.xml');

    // 3. Full crawl with importmap, pagination, skipped query params, POST form warning, 404.html, and redirects
    const routes = new Map([
      [
        '/',
        {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: enc(
            '<script type="importmap">{"imports":{"core":"/js/core.mjs"}}</script>' +
            '<a href="/blog?page=2&amp;utm_medium=email">Page 2</a>' +
            '<a href="/blog?replytocom=99">Reply</a>' +
            '<a href="/feed">Feed</a><a href="/feed/comments">Comments Feed</a>' +
            '<a href="/moved">Moved</a>' +
            '<form method="post" action="/contact"><button>Send</button></form>'
          ),
        },
      ],
      [
        '/blog?page=2',
        { status: 200, headers: { 'content-type': 'text/html' }, body: enc('<h1>Blog Page 2</h1>') },
      ],
      [
        '/js/core.mjs',
        { status: 200, headers: { 'content-type': 'application/javascript' }, body: enc('export const ok = true;') },
      ],
      [
        '/feed',
        { status: 200, headers: { 'content-type': 'application/rss+xml' }, body: enc('<rss><channel/></rss>') },
      ],
      [
        '/feed/comments',
        { status: 200, headers: { 'content-type': 'application/rss+xml' }, body: enc('<rss><channel/></rss>') },
      ],
      [
        '/moved',
        { status: 301, headers: { location: '/blog?page=2' }, body: enc('') },
      ],
    ]);

    const dispatch = async ({ url }) => {
      if (routes.has(url)) {
        return routes.get(url);
      }
      const pathname = new URL(url, 'http://127.0.0.1:8790').pathname;
      if (routes.has(pathname)) {
        return routes.get(pathname);
      }
      return {
        status: 404,
        headers: { 'content-type': 'text/html' },
        body: enc('<!doctype html><h1>Custom 404</h1>'),
      };
    };

    const crawled = await crawlSite({
      dispatch,
      siteUrl: 'http://127.0.0.1:8790',
      seeds: ['/'],
      maxPages: 10,
    });

    assert.ok(crawled.files.has('index.html'));
    assert.ok(crawled.files.has('blog/page-2/index.html'));
    assert.ok(crawled.files.has('js/core.mjs'));
    assert.ok(crawled.files.has('feed/index.xml'));
    assert.ok(crawled.files.has('feed/comments/index.xml'));
    assert.ok(crawled.files.has('404.html'));
    assert.equal(crawled.redirects.length, 1);
    assert.equal(crawled.redirects[0].from, '/moved');
    assert.ok(crawled.warnings.some((w) => w.type === 'dynamic-form'));
  });
});
