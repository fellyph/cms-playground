import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EXIT_CODES, PlaygroundError } from '@cms-playground/core';
import {
  CMS_BRANDS,
  createPalette,
  createProgressReporter,
  createUi,
  formatBytes,
  formatDuration,
  formatError,
  getCmsBrand,
  renderCacheClear,
  renderCacheList,
  renderCmsHeader,
  renderCmsLogo,
  renderList,
  renderRequestLog,
  renderStartBanner,
  resolveColorSupport,
  stripAnsi,
} from '../src/ui.js';

const ASCII_PRINTABLE = /^[\x20-\x7e]+$/;

describe('@cms-playground/cli UI brand registry & ASCII logos', () => {
  it('defines uniform 6-line 19-column pure-ASCII logos and metadata for all built-in adapters', () => {
    const expectedIds = ['joomla', 'wp', 'drupal', 'typo3', 'kirby', 'laravel'];

    for (const id of expectedIds) {
      const brand = CMS_BRANDS[id];
      assert.ok(brand, `Missing brand for ${id}`);
      assert.equal(brand.id, id);
      assert.ok(typeof brand.label === 'string' && brand.label.length > 0);
      assert.ok(typeof brand.tagline === 'string' && brand.tagline.length > 0);
      assert.ok(Number.isInteger(brand.colorCode));
      assert.ok(Number.isInteger(brand.accentCode));
      assert.equal(brand.logo.length, 6, `${id} logo must have 6 lines`);

      for (const [idx, line] of brand.logo.entries()) {
        assert.equal(line.length, 19, `${id} logo line ${idx} must be 19 columns wide (got ${line.length})`);
        assert.match(line, ASCII_PRINTABLE, `${id} logo line ${idx} must be pure printable ASCII`);
      }
    }
  });

  it('resolves wordpress alias to wp and produces a valid 6-line fallback logo for unknown adapters', () => {
    assert.equal(getCmsBrand('wordpress').id, 'wp');
    assert.equal(getCmsBrand('WordPress').id, 'wp');

    const fallback = getCmsBrand({ name: 'grav', label: 'Grav CMS' });
    assert.equal(fallback.id, 'grav');
    assert.equal(fallback.label, 'Grav CMS');
    assert.equal(fallback.logo.length, 6);
    for (const line of fallback.logo) {
      assert.equal(line.length, 19);
      assert.match(line, ASCII_PRINTABLE);
    }
    assert.match(fallback.logo.join('\n'), /GC/);

    const customOverride = getCmsBrand({
      name: 'custom-cms',
      label: 'Custom',
      branding: {
        tagline: 'Custom tagline',
        colorCode: 45,
      },
    });
    assert.equal(customOverride.tagline, 'Custom tagline');
    assert.equal(customOverride.colorCode, 45);
    assert.equal(customOverride.logo.length, 6);
  });

  it('renders plain and colored CMS logos whose stripped output matches the raw ASCII art', () => {
    for (const id of Object.keys(CMS_BRANDS)) {
      const plain = renderCmsLogo(id, { color: false });
      const colored = renderCmsLogo(id, { color: true });

      assert.equal(plain, CMS_BRANDS[id].logo.join('\n'));
      assert.notEqual(colored, plain, `Expected ANSI escape sequences for ${id}`);
      assert.equal(stripAnsi(colored), plain, `Stripped colored logo for ${id} should match plain logo`);
    }
  });
});

describe('@cms-playground/cli UI color capability & formatting', () => {
  it('respects NO_COLOR, FORCE_COLOR, TERM=dumb, agentMode, noColor, and isTTY', () => {
    assert.equal(resolveColorSupport({ env: {}, isTTY: true }), true);
    assert.equal(resolveColorSupport({ env: {}, isTTY: false }), false);
    assert.equal(resolveColorSupport({ env: { FORCE_COLOR: '1' }, isTTY: false }), true);
    assert.equal(resolveColorSupport({ env: { FORCE_COLOR: '0' }, isTTY: false }), false);
    assert.equal(resolveColorSupport({ env: { NO_COLOR: '1', FORCE_COLOR: '1' }, isTTY: true }), false);
    assert.equal(resolveColorSupport({ env: { NO_COLOR: '' }, isTTY: true }), true);
    assert.equal(resolveColorSupport({ env: { TERM: 'dumb', FORCE_COLOR: '1' }, isTTY: true }), false);
    assert.equal(resolveColorSupport({ env: { FORCE_COLOR: '1' }, isTTY: true, agentMode: true }), false);
    assert.equal(resolveColorSupport({ env: { FORCE_COLOR: '1' }, isTTY: true, noColor: true }), false);
  });

  it('formats durations and byte sizes clearly', () => {
    assert.equal(formatDuration(420), '420 ms');
    assert.equal(formatDuration(1840), '1.8 s');
    assert.equal(formatDuration(-5), '0 ms');
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(2048), '2.0 KB');
    assert.equal(formatBytes(3 * 1024 * 1024), '3.0 MB');
  });

  it('styles HTTP request log lines with status colors and preserves plain text when disabled', () => {
    const plain = renderRequestLog('GET /about 200 18 ms', createPalette(false));
    assert.equal(plain, 'GET /about 200 18 ms');

    const palette = createPalette(true);
    for (const [line, expectedCode] of [
      ['GET / 200 12 ms', '\x1b[32m200\x1b[39m'],
      ['GET /old 301 4 ms', '\x1b[36m301\x1b[39m'],
      ['GET /missing 404 9 ms', '\x1b[33m404\x1b[39m'],
      ['POST /boom 500 22 ms', '\x1b[31m500\x1b[39m'],
    ]) {
      const styled = renderRequestLog(line, palette);
      assert.ok(styled.includes(expectedCode), `Expected ${line} to include ${JSON.stringify(expectedCode)}`);
      assert.equal(stripAnsi(styled), line);
    }

    assert.equal(renderRequestLog('Booting PHP 8.4...', createPalette(false)), 'Booting PHP 8.4...');
    assert.equal(stripAnsi(renderRequestLog('Booting PHP 8.4...', palette)), 'Booting PHP 8.4...');
  });
});

describe('@cms-playground/cli UI banners, list, cache, and error renderers', () => {
  it('renders start banner matching E2E parser contracts and optional metadata rows', () => {
    const adapter = { name: 'typo3', label: 'TYPO3' };
    const instance = {
      url: 'http://127.0.0.1:8790',
      adminUrl: 'http://127.0.0.1:8790/typo3',
      username: 'admin',
      password: 'secret-password',
      version: '13.4',
      phpVersion: '8.4',
      mounts: [{ hostPath: '/tmp/ext', vfsPath: '/var/www/html/ext' }],
      loginUrl: 'http://127.0.0.1:8790/__login',
      publishUrl: 'http://127.0.0.1:8790/__publish',
      publishOutputDir: '/tmp/dist',
    };

    const plain = renderStartBanner({
      adapter,
      instance,
      durationMs: 1450,
      siteDir: '/tmp/my-site',
      color: false,
    });

    const lines = plain.split('\n');
    assert.ok(lines.includes('  Site:    http://127.0.0.1:8790/'));
    assert.ok(lines.includes('  Admin:   http://127.0.0.1:8790/typo3'));
    assert.ok(lines.includes('  Login:   admin / secret-password'));
    assert.ok(lines.includes('Press Ctrl+C to stop.'));
    assert.ok(plain.includes('T3'));
    assert.ok(plain.includes('Ready in 1.5 s'));
    assert.ok(plain.includes('SiteDir: /tmp/my-site'));
    assert.ok(plain.includes('Mounts:  /tmp/ext -> /var/www/html/ext'));
    assert.ok(plain.includes('Publish: POST http://127.0.0.1:8790/__publish -> /tmp/dist'));
    assert.ok(plain.includes('Auto-login: http://127.0.0.1:8790/__login'));
    assert.ok(plain.includes('Tip: Fresh TYPO3 installs return 404'));

    const reopened = renderStartBanner({
      adapter,
      instance: { ...instance, password: '(unchanged)', loginUrl: null },
      loginRequested: true,
    });
    assert.doesNotMatch(reopened, /\/__login/);
    assert.match(reopened, /Sign in at the Admin URL/);

    const colored = renderStartBanner({
      adapter,
      instance,
      durationMs: 1450,
      siteDir: '/tmp/my-site',
      color: true,
    });
    assert.notEqual(colored, plain);
    assert.equal(stripAnsi(colored), plain);

    const remoteBanner = renderStartBanner({
      adapter,
      instance: {
        ...instance,
        remoteMount: { location: { formatted: 'spacefast://acme/demo#main' } },
        syncUrl: 'http://127.0.0.1:8790/__sync',
      },
      durationMs: 1450,
      color: false,
    });
    assert.ok(remoteBanner.includes('  Remote:  spacefast://acme/demo#main'));
    assert.ok(remoteBanner.includes('  Sync URL: http://127.0.0.1:8790/__sync'));

    const remoteUriBanner = renderStartBanner({
      adapter,
      instance,
      remoteMount: 'spacefast://acme/raw-uri?claimToken=marker',
      syncUrl: 'http://127.0.0.1:8790/__sync',
      color: true,
    });
    assert.doesNotMatch(remoteUriBanner, /marker/);
    assert.ok(stripAnsi(remoteUriBanner).includes('  Remote:  spacefast://acme/raw-uri'));
    assert.ok(stripAnsi(remoteUriBanner).includes('  Sync URL: http://127.0.0.1:8790/__sync'));
  });

  it('shows the Laravel site and Artisan without admin links or credentials', () => {
    const adapter = { name: 'laravel', label: 'Laravel', adminPath: null, cliEntrypoint: 'artisan' };
    const banner = renderStartBanner({
      adapter,
      instance: { url: 'http://127.0.0.1:8790', phpVersion: '8.4', adminUrl: null, username: null, password: null },
    });
    assert.match(banner, /Site:    http:\/\/127\.0\.0\.1:8790\//);
    assert.doesNotMatch(banner, /Admin:|Login:|null|undefined/);
    const list = renderList([adapter]);
    assert.match(list, /--laravel/);
    assert.match(list, /CLI:\s+artisan/);
    assert.doesNotMatch(list, /Admin:/);
  });

  it('renders CMS header for headless commands', () => {
    const header = renderCmsHeader({
      adapter: { name: 'joomla', label: 'Joomla' },
      action: 'Running blueprint',
      version: '6.2',
      phpVersion: '8.4',
      color: false,
    });

    assert.ok(header.includes("'--- X ---'"));
    assert.ok(header.includes('Joomla - Running blueprint'));
    assert.ok(header.includes('Version: 6.2'));
    assert.ok(header.includes('PHP: 8.4'));
  });

  it('renders CMS flags, logos, aliases, PHP versions, and admin paths', () => {
    const adapters = [
      { name: 'joomla', aliases: ['joomla'], label: 'Joomla', defaultPhp: '8.4', supportedPhp: ['8.3', '8.4'], adminPath: '/administrator/', cliEntrypoint: 'cli/joomla.php' },
      { name: 'wp', aliases: ['wp', 'wordpress'], label: 'WordPress', defaultPhp: '8.4', supportedPhp: ['8.3', '8.4'], adminPath: '/wp-admin/', cliEntrypoint: null },
      { name: 'drupal', aliases: ['drupal'], label: 'Drupal', defaultPhp: '8.4', supportedPhp: ['8.3', '8.4'], adminPath: '/user/login', cliEntrypoint: null },
      { name: 'typo3', aliases: ['typo3'], label: 'TYPO3', defaultPhp: '8.4', supportedPhp: ['8.2', '8.4'], adminPath: '/typo3', cliEntrypoint: 'typo3/sysext/core/bin/typo3' },
      { name: 'kirby', aliases: ['kirby'], label: 'Kirby', defaultPhp: '8.4', supportedPhp: ['8.2', '8.4'], adminPath: '/panel', cliEntrypoint: null },
    ];

    const out = renderList(adapters, { color: false });
    assert.ok(out.includes('Available CMS Playgrounds'));
    assert.match(out, /--joomla/);
    assert.match(out, /--wp/);
    assert.match(out, /--wordpress/);
    assert.match(out, /--drupal/);
    assert.match(out, /--typo3/);
    assert.match(out, /--kirby/);
    assert.match(out, /PHP:/);
    assert.ok(out.includes('cli/joomla.php'));
    assert.ok(out.includes('/ o o \\'));
    assert.ok(out.includes('T3'));
  });

  it('renders cache list and cache clear views cleanly', () => {
    const empty = renderCacheList({ root: '/tmp/cache', buckets: [], totalFiles: 0, totalBytes: 0 });
    assert.ok(empty.includes('Cache root: /tmp/cache'));
    assert.ok(empty.includes('Cache is empty.'));

    const filled = renderCacheList({
      root: '/tmp/cache',
      buckets: [{ name: 'joomla', files: 3, bytes: 4096 }],
      totalFiles: 3,
      totalBytes: 4096,
    });
    assert.ok(filled.includes('Cache root: /tmp/cache'));
    assert.ok(filled.includes('joomla'));
    assert.ok(filled.includes('4.0 KB'));
    assert.ok(filled.includes('Total: 3 file(s), 4.0 KB'));

    const cleared = renderCacheClear({ cleared: true, removedFiles: 2, freedBytes: 2048 }, { cms: 'wp' });
    assert.equal(cleared, 'Cleared --wp cache (2 file(s), 2.0 KB freed).');
    assert.equal(renderCacheClear({ cleared: false }), 'Cache is already empty.');
  });

  it('formats PlaygroundError with Location, Code, Hint, and Try sections', () => {
    const err = new PlaygroundError('Unknown step "bogus"', {
      code: 'invalid_blueprint_step',
      exitCode: EXIT_CODES.VALIDATION,
      pointer: '/steps/1/step',
      suggestions: ['Check the step name against docs/BLUEPRINTS.md.'],
      recovery: 'cms-playground docs blueprints',
    });

    const plain = formatError(err, { color: false });
    assert.ok(plain.startsWith('Error: Unknown step "bogus"'));
    assert.ok(plain.includes('Location: /steps/1/step'));
    assert.ok(plain.includes('Code: invalid_blueprint_step'));
    assert.ok(plain.includes('Hint: Check the step name against docs/BLUEPRINTS.md.'));
    assert.ok(plain.includes('Try: cms-playground docs blueprints'));

    const colored = formatError(err, { color: true });
    assert.notEqual(colored, plain);
    assert.equal(stripAnsi(colored), plain);

    const unknownErr = new PlaygroundError('Boom');
    const unknownOut = formatError(unknownErr, { color: false });
    assert.equal(unknownOut, 'Error: Boom');
  });
});

describe('@cms-playground/cli createProgressReporter', () => {
  function createMockStream(isTTY = false) {
    const chunks = [];
    return {
      isTTY,
      chunks,
      write(chunk) {
        chunks.push(String(chunk));
        return true;
      },
      output() {
        return chunks.join('');
      },
    };
  }

  it('emits nothing in quiet mode', () => {
    const stream = createMockStream(true);
    const reporter = createProgressReporter({ stream, quiet: true, isTTY: true, color: true });
    reporter.log('Booting PHP 8.4...');
    reporter.succeed('Done');
    reporter.fail('Oops');
    reporter.startRequestLogging();
    reporter.log('GET / 200 10 ms');
    reporter.stop();
    assert.equal(stream.output(), '');
  });

  it('writes plain deterministic lines in non-TTY and debug modes without carriage returns', () => {
    for (const opts of [
      { isTTY: false, verbosity: 'normal' },
      { isTTY: true, verbosity: 'debug' },
    ]) {
      const stream = createMockStream(opts.isTTY);
      const reporter = createProgressReporter({ stream, color: false, ...opts });
      reporter.log('Booting PHP 8.4...');
      reporter.log('Mounting 1 directory...');
      reporter.stop();
      reporter.startRequestLogging();
      reporter.log('GET / 200 15 ms');

      const out = stream.output();
      assert.equal(out.includes('\r'), false, 'Non-TTY/debug mode must not use carriage returns');
      assert.equal(out, 'Booting PHP 8.4...\nMounting 1 directory...\nGET / 200 15 ms\n');
    }
  });

  it('keeps animated frames on one row and preserves the full completed path', () => {
    const message = 'Mounting local site /projects/example-with-a-long-directory-name/test-site...';
    const stream = createMockStream(true);
    stream.columns = 48;
    const reporter = createUi({ env: {}, stream }).createProgressReporter();
    reporter.log(message);
    const frame = stripAnsi(stream.output()).replace(/^\r/, '');
    reporter.stop();
    assert.match(frame, /Mounting local site/);
    assert.ok(frame.length < stream.columns, frame);
    assert.ok(stripAnsi(stream.output()).includes(message));
  });

  it('writes plain progress lines on a dumb terminal', () => {
    const stream = createMockStream(true);
    const reporter = createUi({ env: { TERM: 'dumb' }, stream }).createProgressReporter();
    reporter.log('Booting...');
    reporter.stop();
    assert.equal(stream.output(), 'Booting...\n');
  });

  it('animates in-place in TTY mode and clears its interval cleanly on stop/fail', () => {
    const stream = createMockStream(true);
    const ui = createUi({ env: { FORCE_COLOR: '1' }, stream, verbosity: 'normal' });
    const reporter = ui.createProgressReporter();

    reporter.log('Booting PHP 8.4...');
    reporter.log('Configuring Joomla...');
    reporter.stop();
    reporter.startRequestLogging();
    reporter.log('GET / 200 11 ms');

    const raw = stream.output();
    const clean = stripAnsi(raw);
    assert.ok(raw.includes('\r\x1b[2K'), 'TTY mode should update lines in-place');
    assert.ok(clean.includes('✓ Booting PHP 8.4...'));
    assert.ok(clean.includes('✓ Configuring Joomla...'));
    assert.ok(clean.includes('GET / 200 11 ms'));

    const failStream = createMockStream(true);
    const failReporter = createProgressReporter({ stream: failStream, isTTY: true, color: false });
    failReporter.log('Unpacking bundle...');
    failReporter.fail();
    assert.ok(stripAnsi(failStream.output()).includes('fail Unpacking bundle...'));
  });
});
