import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { EXIT_CODES, PlaygroundError, getAdapter } from '@cms-playground/core';
import { isAgentMode, openInBrowser, parseCliArgs, resolveOpenCommand, run, wantsJsonOutput } from '../src/cli.js';

describe('@cms-playground/cli parseCliArgs', () => {
  it('parses start --joomla with defaults', () => {
    const parsed = parseCliArgs(['start', '--joomla']);

    assert.equal(parsed.command, 'start');
    assert.equal(parsed.cms, 'joomla');
    assert.equal(parsed.cmsVersion, null);
    assert.equal(parsed.options.port, 8790);
    assert.equal(parsed.options.portExplicit, false);
  });

  it('parses start --joomla=6.2 with php and port', () => {
    const parsed = parseCliArgs(['start', '--joomla=6.2', '--php=8.3', '--port=9000', '--ready-file=./nested/ready.json']);

    assert.equal(parsed.command, 'start');
    assert.equal(parsed.cms, 'joomla');
    assert.equal(parsed.cmsVersion, '6.2');
    assert.equal(parsed.options.php, '8.3');
    assert.equal(parsed.options.port, 9000);
    assert.equal(parsed.options.portExplicit, true);
    assert.equal(parsed.options.readyFile, './nested/ready.json');

    const zeroPort = parseCliArgs(['start', '--joomla', '--port=0']);
    assert.equal(zeroPort.options.port, 0);
    assert.equal(zeroPort.options.portExplicit, true);

    assert.throws(
      () => parseCliArgs(['start', '--joomla', '--ready-file=']),
      (err) => err instanceof PlaygroundError && err.code === 'missing_option' && err.exitCode === EXIT_CODES.VALIDATION
    );
  });

  it('identifies the invalid port the user entered', () => {
    assert.throws(
      () => parseCliArgs(['start', '--wp', '--port=oops']),
      (error) => error.code === 'invalid_port' && error.message.includes('oops')
    );
  });

  it('parses start --wp and --wordpress alias', () => {
    const a = parseCliArgs(['start', '--wp']);
    const b = parseCliArgs(['start', '--wordpress=6.7']);

    assert.equal(a.cms, 'wp');
    assert.equal(a.cmsVersion, null);
    assert.equal(b.cms, 'wp');
    assert.equal(b.cmsVersion, '6.7');
  });

  it('parses start --drupal, --typo3, and --kirby flags', () => {
    const drupal = parseCliArgs(['start', '--drupal=11.4.13']);
    const typo3 = parseCliArgs(['start', '--typo3=13.4']);
    const kirby = parseCliArgs(['start', '--kirby']);

    assert.equal(drupal.cms, 'drupal');
    assert.equal(drupal.cmsVersion, '11.4.13');
    assert.equal(typo3.cms, 'typo3');
    assert.equal(typo3.cmsVersion, '13.4');
    assert.equal(kirby.cms, 'kirby');
    assert.equal(kirby.cmsVersion, null);
  });

  it('forwards Artisan commands and options to the selected Laravel version', () => {
    const parsed = parseCliArgs(['cli', '--laravel=13', '--', 'route:list', '--json']);
    assert.equal(parsed.cms, 'laravel');
    assert.equal(parsed.cmsVersion, '13');
    assert.deepEqual(parsed.passthrough, ['route:list', '--json']);
  });

  it('rejects --login for Laravel even during a dry run', async () => {
    await assert.rejects(
      run(['start', '--laravel', '--dry-run', '--login'], { env: {} }),
      { code: 'unsupported_operation', exitCode: EXIT_CODES.VALIDATION }
    );
  });

  it('parses cli passthrough arguments after --', () => {
    const parsed = parseCliArgs(['cli', '--joomla', '--site=./site', '--', 'user:list', '--format=json']);

    assert.equal(parsed.command, 'cli');
    assert.equal(parsed.cms, 'joomla');
    assert.equal(parsed.options.site, './site');
    assert.deepEqual(parsed.passthrough, ['user:list', '--format=json']);
  });

  it('parses repeatable --mount flags', () => {
    const parsed = parseCliArgs([
      'start',
      '--joomla',
      '--mount=./a:/var/www/html/plugins/system/a',
      '--mount=./b:/var/www/html/plugins/system/b',
    ]);

    assert.equal(parsed.options.mounts.length, 2);
    assert.equal(parsed.options.mounts[0].vfsPath, '/var/www/html/plugins/system/a');
    assert.equal(parsed.options.mounts[1].vfsPath, '/var/www/html/plugins/system/b');
  });

  it('parses --auto-mount with and without an explicit directory', () => {
    const cwdMount = parseCliArgs(['start', '--joomla', '--auto-mount']);
    const dirMount = parseCliArgs(['start', '--wp', '--auto-mount=./my-plugin']);

    assert.equal(cwdMount.options.autoMount, true);
    assert.equal(dirMount.options.autoMount, './my-plugin');
  });

  it('parses run-blueprint and build-snapshot with --mount-before-install and --verbosity', () => {
    const bp = parseCliArgs([
      'run-blueprint',
      '--joomla=6.2',
      '--blueprint=./bp.json',
      '--mount-before-install=./overlay:/var/www/html/overlay',
      '--verbosity=debug',
    ]);

    assert.equal(bp.command, 'run-blueprint');
    assert.equal(bp.cms, 'joomla');
    assert.equal(bp.cmsVersion, '6.2');
    assert.equal(bp.options.blueprint, './bp.json');
    assert.equal(bp.options.mountsBeforeInstall.length, 1);
    assert.equal(bp.options.mountsBeforeInstall[0].vfsPath, '/var/www/html/overlay');
    assert.equal(bp.options.verbosity, 'debug');
    assert.equal(bp.options.quiet, false);

    const snap = parseCliArgs(['build-snapshot', '--wp', '--output=./out.zip', '--verbosity=quiet']);
    assert.equal(snap.command, 'build-snapshot');
    assert.equal(snap.cms, 'wp');
    assert.equal(snap.options.output, './out.zip');
    assert.equal(snap.options.quiet, true);
  });

  it('parses setup agent with flags', () => {
    const parsed = parseCliArgs([
      'setup',
      'agent',
      '--agent',
      'claude-code',
      '--agent=cursor',
      '-p',
      '-y',
      '--skip-mcp',
      '--dry-run',
      '--force',
    ]);

    assert.equal(parsed.command, 'setup');
    assert.equal(parsed.subcommand, 'agent');
    assert.deepEqual(parsed.options.agents, ['claude-code', 'cursor']);
    assert.equal(parsed.options.project, true);
    assert.equal(parsed.options.yes, true);
    assert.equal(parsed.options.skipMcp, true);
    assert.equal(parsed.options.dryRun, true);
    assert.equal(parsed.options.force, true);
  });

  it('rejects invalid verbosity', () => {
    assert.throws(() => parseCliArgs(['start', '--joomla', '--verbosity=loud']), /Invalid verbosity/);
  });

  it('rejects multiple CMS flags', () => {
    assert.throws(() => parseCliArgs(['start', '--joomla', '--wp']), /Multiple CMS flags/);
  });

  it('rejects unknown options', () => {
    assert.throws(() => parseCliArgs(['start', '--joomla', '--nope']), /Unknown option/);
  });

  it('rejects empty inline option values', () => {
    for (const flag of ['--port=', '--php=', '--host=', '--site=', '--blueprint=', '--output=', '--mount=', '--verbosity=', '--cwd=']) {
      assert.throws(() => parseCliArgs(['start', '--joomla', flag]), /requires a value/, `Expected ${flag} to throw`);
    }
  });

  it('parses --cwd before all other options so --mount resolves relative to --cwd', () => {
    const parsed = parseCliArgs([
      'start',
      '--joomla',
      '--mount=./plugin:/var/www/html/plugins/system/demo',
      '--cwd=/tmp/project-root',
      '--json',
    ]);

    assert.equal(parsed.options.cwd, resolve('/tmp/project-root'));
    assert.equal(parsed.options.json, true);
    assert.equal(parsed.options.mounts[0].hostPath, resolve('/tmp/project-root', './plugin'));
  });

  it('enables agent mode on CMS_PLAYGROUND_AGENT=1 or CI=1 (and ignores CI=true)', () => {
    assert.equal(isAgentMode({ CMS_PLAYGROUND_AGENT: '1' }), true);
    assert.equal(isAgentMode({ CI: '1' }), true);
    assert.equal(isAgentMode({ CI: 'true' }), false);
    assert.equal(isAgentMode({}), false);

    const agentParsed = parseCliArgs(['list'], { env: { CMS_PLAYGROUND_AGENT: '1' } });
    assert.equal(agentParsed.options.agentMode, true);
    assert.equal(agentParsed.options.json, true);
    assert.equal(agentParsed.options.yes, true);
    assert.equal(agentParsed.options.noColor, true);

    assert.equal(wantsJsonOutput(['list', '--json'], {}), true);
    assert.equal(wantsJsonOutput(['cli', '--joomla', '--', '--json'], {}), false);
    assert.equal(wantsJsonOutput(['list'], { CI: '1' }), true);
    assert.equal(wantsJsonOutput(['--cwd', 'project', 'mcp'], { CI: '1' }), false);
    assert.equal(wantsJsonOutput(['--cwd', 'mcp', 'list', '--json'], {}), true);
  });
});

describe('@cms-playground/cli run() command dispatch', () => {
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

  it('prints usage help for --help, -h, and empty argv', async () => {
    for (const argv of [['--help'], ['-h'], []]) {
      const { result, output } = await captureLogs(() => run(argv));
      assert.equal(result, 0);
      assert.match(output, /Usage:/);
      assert.match(output, /--laravel.*CLI artisan/);
      assert.match(output, /\bstart\b/);
      assert.match(output, /\brun-blueprint\b/);
      assert.match(output, /\blist\b/);
    }
  });

  it('fits help and list into a 48×24 terminal and preserves the full reference', async (t) => {
    const stream = { isTTY: true, columns: 48 };
    t.mock.getter(process, 'stdout', () => stream);
    const output = async (...argv) => (await captureLogs(() => run(argv, { env: { NO_COLOR: '1' } }))).output;

    const help = await output('--help');
    const list = await output('list');
    const { adapters } = JSON.parse(await output('list', '--json')).data;
    for (const screen of [help, list]) {
      const lines = screen.split('\n');
      assert.ok(lines.length < 24 && lines.every((line) => line.length <= 48), screen);
      assert.match(screen, /cms-playground start --wp/);
      assert.match(screen, /--all/);
      for (const adapter of adapters) {
        assert.ok(screen.includes(`--${adapter.name}`));
      }
    }

    const reference = JSON.parse(await output('--help', '--json')).data;
    for (const command of reference.commands) assert.ok(help.includes(command), command);
    assert.match(reference.help, /--mount-before-install/);
    assert.equal(await output('--help', '--all'), reference.help);
    const fullList = await output('list', '--all');
    assert.match(fullList, /--wordpress/);
    assert.match(fullList, /\/wp-admin\//);
    stream.isTTY = false;
    assert.equal(await output('--help'), reference.help);
    assert.equal(await output('list'), fullList);
  });

  it('prints focused per-command help for `<command> --help` and `<command> --help --json`', async () => {
    const startHelp = await captureLogs(() => run(['start', '--help'], { env: {} }));
    assert.equal(startHelp.result, 0);
    assert.match(startHelp.output, /cms-playground start/);
    assert.match(startHelp.output, /--port=/);
    assert.match(startHelp.output, /--help/);
    assert.equal(startHelp.output.includes('setup agent'), false);
    assert.equal(startHelp.output.includes('cache path'), false);

    const jsonHelp = await captureLogs(() => run(['fetch', '--help', '--json'], { env: {} }));
    assert.equal(jsonHelp.result, 0);
    const parsed = JSON.parse(jsonHelp.output);
    assert.equal(parsed.data.command, 'fetch');
    assert.match(parsed.data.usage, /cms-playground fetch/);
    assert.ok(Array.isArray(parsed.data.flags));
    assert.ok(parsed.data.flags.some((f) => f.name === '--verify-status'));
    assert.equal(typeof parsed.data.help, 'string');
  });

  it('lists registered CMS adapters for list command', async () => {
    const { result, output } = await captureLogs(() => run(['list', '--all']));
    assert.equal(result, 0);
    assert.match(output, /--joomla/);
    assert.match(output, /--wp/);
    assert.match(output, /PHP:/);
  });

  it('rejects missing CMS flag, unknown commands, and missing required command options', async () => {
    await assert.rejects(() => run(['start']), /Missing CMS flag/);
    await assert.rejects(() => run(['bogus', '--joomla']), /Unknown command "bogus"/);
    await assert.rejects(() => run(['run-blueprint', '--joomla']), /--blueprint/);
    await assert.rejects(() => run(['build-snapshot', '--wp']), /--output/);
    await assert.rejects(() => run(['cli', '--wp']), /does not define a CLI entrypoint/);
  });

  it('dispatches run-blueprint against a local --site and prints a summary unless --quiet is set', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'cms-pg-cli-run-'));
    try {
      writeFileSync(join(workDir, 'wp-config.php'), "<?php\ndefine('WP_DEBUG', false);\n");
      const bpPath = join(workDir, 'bp.json');
      writeFileSync(
        bpPath,
        JSON.stringify({
          steps: [{ step: 'writeFile', path: 'created.txt', data: 'via-cli-run' }],
        })
      );

      const { result, output } = await captureLogs(() =>
        run(['run-blueprint', '--wp', `--site=${workDir}`, `--blueprint=${bpPath}`, '--quiet'])
      );
      assert.equal(result, 0);
      assert.equal(output, '');
      assert.equal(readFileSync(join(workDir, 'created.txt'), 'utf8'), 'via-cli-run');

      const normal = await captureLogs(() =>
        run(['run-blueprint', '--wp', `--site=${workDir}`, `--blueprint=${bpPath}`, '--verbosity=normal'], { env: {} })
      );
      assert.equal(normal.result, 0);
      assert.match(normal.output, /Ran 1 blueprint step\(s\) on WordPress/);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('emits { data } JSON receipts for list --json and run-blueprint --json with --cwd', async () => {
    const { result: listCode, output: listOut } = await captureLogs(() => run(['list', '--json']));
    assert.equal(listCode, 0);
    const listJson = JSON.parse(listOut);
    assert.ok(Array.isArray(listJson.data.adapters));
    assert.ok(listJson.data.adapters.some((a) => a.name === 'joomla'));
    assert.ok(listJson.data.adapters.some((a) => a.name === 'wp'));

    const workDir = mkdtempSync(join(tmpdir(), 'cms-pg-cli-cwd-'));
    try {
      const siteDir = join(workDir, 'site');
      mkdirSync(siteDir, { recursive: true });
      writeFileSync(join(siteDir, 'wp-config.php'), "<?php\ndefine('WP_DEBUG', false);\n");
      writeFileSync(
        join(workDir, 'bp.json'),
        JSON.stringify({
          steps: [{ step: 'writeFile', path: 'cwd-marker.txt', data: 'from-cwd' }],
        })
      );

      const { result, output } = await captureLogs(() =>
        run(['run-blueprint', '--wp', '--site=./site', '--blueprint=./bp.json', `--cwd=${workDir}`, '--json'])
      );

      assert.equal(result, 0);
      const parsed = JSON.parse(output);
      assert.equal(parsed.data.cms, 'wp');
      assert.equal(parsed.data.stepsRun, 1);
      assert.equal(readFileSync(join(siteDir, 'cwd-marker.txt'), 'utf8'), 'from-cwd');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('rejects nonexistent --cwd with NOT_FOUND exit code', async () => {
    await assert.rejects(
      () => run(['list', '--cwd=/nonexistent-cms-pg-cwd-99999']),
      (err) => err instanceof PlaygroundError && err.code === 'cwd_not_found' && err.exitCode === EXIT_CODES.NOT_FOUND
    );
  });

  it('parses and executes cache path, ls, clear, and --reset flag', async () => {
    const parsedReset = parseCliArgs(['start', '--joomla', '--site=./my-site', '--reset']);
    assert.equal(parsedReset.options.reset, true);
    assert.equal(parsedReset.options.site, './my-site');

    const parsedCache = parseCliArgs(['cache', 'clear', '--joomla', '--json']);
    assert.equal(parsedCache.command, 'cache');
    assert.equal(parsedCache.subcommand, 'clear');
    assert.equal(parsedCache.cms, 'joomla');
    assert.equal(parsedCache.options.json, true);

    const workDir = mkdtempSync(join(tmpdir(), 'cms-pg-cli-cache-'));
    const cacheRoot = join(workDir, 'cache');
    const prevCacheDir = process.env.CMS_PLAYGROUND_CACHE_DIR;

    try {
      process.env.CMS_PLAYGROUND_CACHE_DIR = cacheRoot;

      const { result: pathCode, output: pathOut } = await captureLogs(() => run(['cache', 'path', '--json']));
      assert.equal(pathCode, 0);
      assert.deepEqual(JSON.parse(pathOut).data, { path: cacheRoot, exists: false });

      mkdirSync(join(cacheRoot, 'joomla'), { recursive: true });
      writeFileSync(join(cacheRoot, 'joomla', 'site.zip'), 'abcdef');

      const { result: lsCode, output: lsOut } = await captureLogs(() => run(['cache', 'ls', '--json']));
      assert.equal(lsCode, 0);
      const lsData = JSON.parse(lsOut).data;
      assert.equal(lsData.totalFiles, 1);
      assert.equal(lsData.totalBytes, 6);

      const { result: clearCode, output: clearOut } = await captureLogs(() =>
        run(['cache', 'clear', '--joomla', '--json'])
      );
      assert.equal(clearCode, 0);
      const clearData = JSON.parse(clearOut).data;
      assert.equal(clearData.cleared, true);
      assert.equal(clearData.removedFiles, 1);

      await assert.rejects(
        () => run(['cache', 'bogus']),
        (err) => err instanceof PlaygroundError && err.code === 'unknown_command'
      );
    } finally {
      if (prevCacheDir === undefined) {
        delete process.env.CMS_PLAYGROUND_CACHE_DIR;
      } else {
        process.env.CMS_PLAYGROUND_CACHE_DIR = prevCacheDir;
      }
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('parses publish-static command and start --publish-static flags', () => {
    const cmd = parseCliArgs([
      'publish-static',
      '--wp=6.7',
      '--output=./public',
      '--base-url=https://example.com',
      '--target=local',
      '--clean',
      '--fail-on-error',
      '--max-pages=100',
      '--exclude=/private',
      '--exclude=/drafts',
    ]);

    assert.equal(cmd.command, 'publish-static');
    assert.equal(cmd.cms, 'wp');
    assert.equal(cmd.cmsVersion, '6.7');
    assert.equal(cmd.options.output, './public');
    assert.equal(cmd.options.baseUrl, 'https://example.com');
    assert.equal(cmd.options.target, 'local');
    assert.equal(cmd.options.clean, true);
    assert.equal(cmd.options.failOnError, true);
    assert.equal(cmd.options.maxPages, 100);
    assert.deepEqual(cmd.options.exclude, ['/private', '/drafts']);

    const flagDefault = parseCliArgs(['start', '--joomla', '--publish-static']);
    assert.equal(flagDefault.command, 'start');
    assert.equal(flagDefault.options.publishStatic, true);

    const flagDir = parseCliArgs(['start', '--kirby', '--publish-static=./out']);
    assert.equal(flagDir.command, 'start');
    assert.equal(flagDir.options.publishStatic, './out');

    assert.throws(() => parseCliArgs(['publish-static', '--wp', '--max-pages=0']), /Invalid --max-pages/);
  });

  it('returns non-zero exit code on publish-static --fail-on-error when crawl errors occur', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'cms-pg-cli-publish-fail-'));
    try {
      const siteDir = join(workDir, 'site');
      const outDir = join(workDir, 'dist');
      mkdirSync(siteDir, { recursive: true });
      writeFileSync(join(siteDir, 'wp-config.php'), "<?php\ndefine('WP_DEBUG', false);\n");
      writeFileSync(
        join(siteDir, 'index.php'),
        `<?php
$uri = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
if ($uri === '/broken-page') {
  http_response_code(404);
  header('Content-Type: text/html; charset=utf-8');
  echo '<html><body>Not Found</body></html>';
  exit;
}
header('Content-Type: text/html; charset=utf-8');
echo '<html><body><a href="/broken-page">Broken</a></body></html>';
`
      );

      const okRun = await captureLogs(() =>
        run(['publish-static', '--wp', `--site=${siteDir}`, `--output=${outDir}`, '--json'])
      );
      assert.equal(okRun.result, EXIT_CODES.OK);
      const okPayload = JSON.parse(okRun.output);
      assert.equal(okPayload.data.errors.length, 1);

      const failRun = await captureLogs(() =>
        run(['publish-static', '--wp', `--site=${siteDir}`, `--output=${outDir}`, '--fail-on-error', '--json'])
      );
      assert.equal(failRun.result, EXIT_CODES.UNKNOWN);
      const failPayload = JSON.parse(failRun.output);
      assert.equal(failPayload.data.errors[0].path, '/broken-page');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('parses --login/--open, suppresses browser open in CI/agent mode, and implements auto-login for adapters with admin panels', async () => {
    const parsed = parseCliArgs(['start', '--wp', '--login', '--open']);
    assert.equal(parsed.options.login, true);
    assert.equal(parsed.options.open, true);

    assert.deepEqual(resolveOpenCommand('http://127.0.0.1:8790', 'darwin'), { command: 'open', args: ['http://127.0.0.1:8790'] });
    assert.deepEqual(resolveOpenCommand('http://127.0.0.1:8790', 'linux'), { command: 'xdg-open', args: ['http://127.0.0.1:8790'] });
    assert.deepEqual(resolveOpenCommand('http://127.0.0.1:8790', 'win32'), { command: 'cmd', args: ['/c', 'start', '', 'http://127.0.0.1:8790'] });

    let spawned = [];
    const mockSpawn = (command, args) => {
      spawned.push({ command, args });
      return { unref() {} };
    };

    assert.deepEqual(openInBrowser('http://127.0.0.1:8790', { env: { CI: '1' }, spawnImpl: mockSpawn }), {
      opened: false,
      reason: 'agent_mode',
    });
    assert.deepEqual(openInBrowser('http://127.0.0.1:8790', { env: { CMS_PLAYGROUND_AGENT: '1' }, spawnImpl: mockSpawn }), {
      opened: false,
      reason: 'agent_mode',
    });
    assert.deepEqual(openInBrowser('http://127.0.0.1:8790', { env: {}, json: true, spawnImpl: mockSpawn }), {
      opened: false,
      reason: 'agent_mode',
    });
    assert.equal(spawned.length, 0);

    const interactive = openInBrowser('http://127.0.0.1:8790/__login', {
      env: {},
      platform: 'darwin',
      spawnImpl: mockSpawn,
    });
    assert.equal(interactive.opened, true);
    assert.deepEqual(spawned[0], { command: 'open', args: ['http://127.0.0.1:8790/__login'] });

    // Verify the adapters with admin panels extract CSRF/form tokens and cookies on autoLogin.
    const joomlaRes = await getAdapter('joomla').autoLogin({
      url: 'http://127.0.0.1:8790',
      username: 'admin',
      password: 'pw',
      dispatch: async ({ method }) => {
        if (method === 'GET') {
          return {
            status: 200,
            headers: { 'set-cookie': ['j_sid=abc; Path=/'] },
            body: Buffer.from('<input type="hidden" name="0123456789abcdef0123456789abcdef" value="1">'),
          };
        }
        return { status: 303, headers: { location: '/administrator/index.php', 'set-cookie': ['j_auth=xyz; Path=/'] }, body: Buffer.from('') };
      },
    });
    assert.equal(joomlaRes.status, 302);
    assert.deepEqual(joomlaRes.cookies, ['j_sid=abc; Path=/', 'j_auth=xyz; Path=/']);

    const wpRes = await getAdapter('wp').autoLogin({
      url: 'http://127.0.0.1:8790',
      username: 'admin',
      password: 'pw',
      dispatch: async () => ({
        status: 302,
        headers: { location: '/wp-admin/', 'set-cookie': ['wordpress_logged_in=tok; Path=/'] },
        body: Buffer.from(''),
      }),
    });
    assert.equal(wpRes.location, '/wp-admin/');
    assert.deepEqual(wpRes.cookies, ['wordpress_logged_in=tok; Path=/']);

    const drupalRes = await getAdapter('drupal').autoLogin({
      url: 'http://127.0.0.1:8790',
      username: 'admin',
      password: 'pw',
      dispatch: async ({ method, body }) => {
        if (method === 'GET') {
          return {
            status: 200,
            headers: {},
            body: Buffer.from('<input type="hidden" name="form_build_id" value="form-123">'),
          };
        }
        assert.match(Buffer.from(body).toString('utf8'), /form_build_id=form-123/);
        return { status: 303, headers: { 'set-cookie': ['SSESS1=ok; Path=/'] }, body: Buffer.from('') };
      },
    });
    assert.equal(drupalRes.location, '/admin/content');
    assert.deepEqual(drupalRes.cookies, ['SSESS1=ok; Path=/']);

    const typo3Res = await getAdapter('typo3').autoLogin({
      url: 'http://127.0.0.1:8790',
      username: 'admin',
      password: 'pw',
      dispatch: async ({ method, body }) => {
        if (method === 'GET') {
          return {
            status: 200,
            headers: {},
            body: Buffer.from('<input type="hidden" name="__RequestToken" value="req-tok-1">'),
          };
        }
        assert.match(Buffer.from(body).toString('utf8'), /__RequestToken=req-tok-1/);
        return { status: 303, headers: { 'set-cookie': ['be_typo_user=1; Path=/'] }, body: Buffer.from('') };
      },
    });
    assert.equal(typo3Res.location, '/typo3');
    assert.deepEqual(typo3Res.cookies, ['be_typo_user=1; Path=/']);

    const kirbyRes = await getAdapter('kirby').autoLogin({
      url: 'http://127.0.0.1:8790',
      username: 'admin@example.com',
      password: 'pw',
      dispatch: async ({ method, headers }) => {
        if (method === 'GET') {
          return {
            status: 200,
            headers: { 'set-cookie': ['kirby_session=s1; Path=/'] },
            body: Buffer.from('{"csrf":"k-csrf-9"}'),
          };
        }
        assert.equal(headers['x-csrf'], 'k-csrf-9');
        return { status: 200, headers: { 'set-cookie': ['kirby_auth=s2; Path=/'] }, body: Buffer.from('{"status":"ok"}') };
      },
    });
    assert.equal(kirbyRes.location, '/panel');
    assert.deepEqual(kirbyRes.cookies, ['kirby_session=s1; Path=/', 'kirby_auth=s2; Path=/']);
  });

  it('validates run-blueprint --dry-run offline without booting PHP-WASM', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'cms-pg-bp-dry-'));
    try {
      const validBp = join(workDir, 'valid.json');
      writeFileSync(
        validBp,
        JSON.stringify({
          steps: [
            { step: 'setSiteOption', option: 'blogname', value: 'Dry Run' },
            { step: 'writeFile', path: 'check.txt', data: 'ok' },
          ],
        })
      );

      const jsonRun = await captureLogs(() =>
        run(['run-blueprint', '--wp', `--blueprint=${validBp}`, '--dry-run', '--json'])
      );
      assert.equal(jsonRun.result, EXIT_CODES.OK);
      const parsed = JSON.parse(jsonRun.output);
      assert.equal(parsed.data.dryRun, true);
      assert.equal(parsed.data.valid, true);
      assert.equal(parsed.data.stepsCount, 2);
      assert.deepEqual(parsed.data.steps.map((s) => s.step), ['setSiteOption', 'writeFile']);

      const humanRun = await captureLogs(() =>
        run(['run-blueprint', '--wp', `--blueprint=${validBp}`, '--dry-run'])
      );
      assert.equal(humanRun.result, EXIT_CODES.OK);
      assert.match(humanRun.output, /Blueprint valid: 2 step\(s\).*dry run/);

      const invalidBp = join(workDir, 'invalid.json');
      writeFileSync(invalidBp, JSON.stringify({ steps: [{ step: 'setSiteOption' }] }));
      await assert.rejects(
        () => run(['run-blueprint', '--wp', `--blueprint=${invalidBp}`, '--dry-run']),
        (err) =>
          err instanceof PlaygroundError &&
          err.code === 'invalid_blueprint_step' &&
          err.exitCode === EXIT_CODES.VALIDATION &&
          err.pointer === '/steps/0/option'
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('parses --workers=<n|auto> and rejects invalid worker counts', () => {
    assert.equal(parseCliArgs(['start', '--wp']).options.workers, 1);
    assert.equal(parseCliArgs(['start', '--wp', '--workers=4']).options.workers, 4);
    assert.equal(parseCliArgs(['start', '--wp', '--workers', 'auto']).options.workers, 'auto');
    assert.throws(
      () => parseCliArgs(['start', '--wp', '--workers=0']),
      (err) => err instanceof PlaygroundError && err.code === 'invalid_option'
    );
    assert.throws(
      () => parseCliArgs(['start', '--wp', '--workers=abc']),
      (err) => err instanceof PlaygroundError && err.code === 'invalid_option'
    );
  });

  it('parses remote mount, sync, and remote publish flags and validates --direction and --access', () => {
    const startParsed = parseCliArgs([
      'start',
      '--wp',
      '--remote-mount=spacefast://acme/my-site',
      '--remote-branch=preview',
      '--sync-on-exit',
      '--publish-static',
      '--target=spacefast',
      '--space=my-site',
      '--team=acme',
      '--access=team',
      '--message=Initial deploy',
    ]);

    assert.equal(startParsed.options.remoteMount, 'spacefast://acme/my-site');
    assert.equal(startParsed.options.remoteBranch, 'preview');
    assert.equal(startParsed.options.syncOnExit, true);
    assert.equal(startParsed.options.target, 'spacefast');
    assert.equal(startParsed.options.targetExplicit, true);
    assert.equal(startParsed.options.space, 'my-site');
    assert.equal(startParsed.options.team, 'acme');
    assert.equal(startParsed.options.access, 'team');
    assert.equal(startParsed.options.message, 'Initial deploy');

    const aliasParsed = parseCliArgs([
      'sync',
      '--joomla',
      '--remote=git+https://example.com/repo.git',
      '--direction=pull',
      '--force',
      '--dry-run',
      '--message=Sync pull',
    ]);
    assert.equal(aliasParsed.command, 'sync');
    assert.equal(aliasParsed.options.remoteMount, 'git+https://example.com/repo.git');
    assert.equal(aliasParsed.options.direction, 'pull');
    assert.equal(aliasParsed.options.force, true);
    assert.equal(aliasParsed.options.dryRun, true);
    assert.equal(aliasParsed.options.message, 'Sync pull');

    for (const dir of ['push', 'pull', 'status']) {
      assert.equal(parseCliArgs(['sync', '--wp', `--direction=${dir}`]).options.direction, dir);
    }

    for (const level of ['private', 'team', 'public']) {
      assert.equal(parseCliArgs(['publish-static', '--wp', `--access=${level}`]).options.access, level);
    }

    assert.throws(
      () => parseCliArgs(['sync', '--wp', '--direction=merge']),
      (err) => err instanceof PlaygroundError && err.code === 'invalid_option' && err.exitCode === EXIT_CODES.VALIDATION
    );

    assert.throws(
      () => parseCliArgs(['publish-static', '--wp', '--access=internal']),
      (err) => err instanceof PlaygroundError && err.code === 'invalid_option' && err.exitCode === EXIT_CODES.VALIDATION
    );
  });

  it('shows local file changes for sync status and push previews', async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'cms-pg-cli-sync-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    mkdirSync(join(cwd, 'site'));
    writeFileSync(join(cwd, 'site', 'wp-config.php'), '<?php // test');
    const remote = pathToFileURL(join(cwd, 'remote')).href;
    const args = ['sync', '--wp', '--site=site', `--remote-mount=${remote}`];
    for (const flag of ['--direction=status', '--dry-run']) {
      const { result, output } = await captureLogs(() => run([...args, flag], { cwd, env: {} }));
      assert.equal(result, EXIT_CODES.OK);
      assert.match(output, /1 added, 0 modified, 0 deleted/);
      assert.match(output, /No files written/);
      assert.doesNotMatch(output, /push completed/);
    }
  });

  it('prints sync --help and rejects sync without --remote-mount', async () => {
    const helpRun = await captureLogs(() => run(['sync', '--help'], { env: {} }));
    assert.equal(helpRun.result, EXIT_CODES.OK);
    assert.match(helpRun.output, /cms-playground sync/);
    assert.match(helpRun.output, /--remote-mount=/);
    assert.match(helpRun.output, /--direction=/);

    const helpJson = await captureLogs(() => run(['sync', '--help', '--json'], { env: {} }));
    assert.equal(helpJson.result, EXIT_CODES.OK);
    const parsed = JSON.parse(helpJson.output);
    assert.equal(parsed.data.command, 'sync');
    assert.ok(parsed.data.flags.some((f) => f.name === '--remote-mount'));

    const workDir = mkdtempSync(join(tmpdir(), 'cms-pg-cli-sync-missing-'));
    try {
      await assert.rejects(
        () => run(['sync', '--wp'], { cwd: workDir, env: {} }),
        (err) => err instanceof PlaygroundError && err.code === 'missing_option' && err.exitCode === EXIT_CODES.VALIDATION
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
