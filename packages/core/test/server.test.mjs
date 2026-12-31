import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  PREPARED_META_FILE,
  buildSnapshot,
  runBlueprintHeadless,
  runCmsCli,
  startPlayground,
} from '../src/index.js';

function createBaseAdapter(overrides = {}) {
  return {
    name: 'test-srv',
    label: 'Test Server',
    defaultPhp: '8.4',
    supportedPhp: ['8.4'],
    defaultVersion: '1.0',
    adminPath: '/admin/',
    async resolveBundle() {
      return { version: '1.0' };
    },
    async configure({ php, documentRoot }) {
      php.writeFile(`${documentRoot}/index.php`, '<?php echo "hello";');
    },
    getFileNotFoundAction() {
      return { type: 'internal-redirect', uri: '/index.php' };
    },
    ...overrides,
  };
}

describe('@cms-playground/core server lifecycle and error paths', () => {
  for (const workers of [1, 2]) {
    it(`sees files removed by native commands on the running site (workers=${workers})`, async (t) => {
      const assets = mkdtempSync(join(tmpdir(), 'cms-pg-cli-assets-'));
      t.after(() => rmSync(assets, { recursive: true, force: true }));
      writeFileSync(join(assets, 'name.txt'), 'online');
      const adapter = createBaseAdapter({
        publicDir: 'public',
        cliEntrypoint: 'artisan',
        async configure({ php, documentRoot }) {
          php.mkdir(`${documentRoot}/public`);
          php.writeFile(`${documentRoot}/maintenance`, 'down');
          php.writeFile(`${documentRoot}/public/index.php`, `<?php
            echo file_exists(__DIR__.'/../maintenance') ? 'offline' : file_get_contents(__DIR__.'/assets/name.txt');`);
          php.writeFile(`${documentRoot}/artisan`, '<?php unlink("maintenance");');
        },
      });
      const instance = await startPlayground({
        adapter, workers, listen: false, quiet: true,
        mounts: [{ hostPath: assets, vfsPath: '/var/www/html/public/assets' }],
      });
      t.after(() => instance.close());
      const read = async () => new TextDecoder().decode((await instance.dispatch({ url: '/' })).body);
      assert.equal(await read(), 'offline');
      assert.equal((await instance.runCli(['up'])).exitCode, 0);
      assert.equal(await read(), 'online');
    });

    it(`serves only the public directory while keeping the application root for CLI and Blueprints (workers=${workers})`, async (t) => {
      const dir = mkdtempSync(join(tmpdir(), 'cms-pg-web-root-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const blueprintSource = join(dir, 'blueprint.json');
      writeFileSync(blueprintSource, JSON.stringify({
        steps: [
          { step: 'writeFile', path: 'private.txt', data: 'private' },
          { step: 'writeFile', path: 'public/asset.txt', data: 'asset' },
        ],
      }));
      const adapter = createBaseAdapter({
        publicDir: 'public',
        adminPath: null,
        cliEntrypoint: 'artisan',
        async configure({ php, documentRoot }) {
          php.mkdir(`${documentRoot}/public`);
          php.writeFile(`${documentRoot}/public/index.php`, '<?php echo $_SERVER["DOCUMENT_ROOT"].$_SERVER["REQUEST_URI"];');
          php.writeFile(`${documentRoot}/public/.htaccess`, 'private');
          php.symlink('../private.txt', `${documentRoot}/public/link.txt`);
          php.writeFile(`${documentRoot}/artisan`, '<?php echo file_get_contents("private.txt");');
          return { version: '13.1.0' };
        },
        getFileNotFoundAction(path) {
          return path === '/route' ? { type: 'internal-redirect', uri: '/index.php' } : { type: '404' };
        },
      });
      const instance = await startPlayground({ adapter, workers, listen: false, quiet: true, blueprintSource });
      t.after(() => instance.close());
      const read = async (url) => new TextDecoder().decode((await instance.dispatch({ url })).body);
      assert.equal(await read('/'), '/var/www/html/public/');
      assert.equal(await read('/route?ok=1'), '/var/www/html/public/route?ok=1');
      assert.equal(await read('/asset.txt'), 'asset');
      for (const url of ['/private.txt', '/artisan', '/public/asset.txt', '/%252e%252e%252fprivate.txt', '/.htaccess', '/link.txt']) {
        assert.equal((await instance.dispatch({ url })).status, 404, url);
      }
      const cli = await instance.runCli();
      assert.equal(cli.stdout, 'private');
      assert.equal(cli.version, '13.1.0');
      assert.equal(instance.version, '13.1.0');
      assert.equal(instance.landingUrl, `${instance.url}/`);
      assert.equal(instance.adminUrl, null);
      assert.equal(instance.username, null);
      assert.equal(instance.password, null);
    });
  }

  it('rejects Windows separators in resolved public symlinks on every platform', async (t) => {
    const adapter = createBaseAdapter({
      publicDir: 'public',
      async configure({ php, documentRoot }) {
        const root = `${documentRoot}/public`;
        php.mkdir(root);
        // MEMFS treats backslashes literally, reproducing the path PHP-WASM
        // returns when NODEFS reads a Windows link to the parent directory.
        const target = '..\\private.txt';
        php.writeFile(`${root}/${target}`, 'private');
        php.symlink(target, `${root}/link.txt`);
        php.writeFile(`${root}/asset.txt`, 'public');
        php.symlink('asset.txt', `${root}/safe.txt`);
      },
    });
    const instance = await startPlayground({ adapter, listen: false, quiet: true });
    t.after(() => instance.close());
    const asset = await instance.dispatch({ url: '/safe.txt' });
    assert.equal(new TextDecoder().decode(asset.body), 'public');
    assert.equal((await instance.dispatch({ url: '/link.txt' })).status, 404);
  });

  it('checks the adapter version and public directory before clearing a persistent site', async (t) => {
    const site = mkdtempSync(join(tmpdir(), 'cms-pg-reset-checks-'));
    t.after(() => rmSync(site, { recursive: true, force: true }));
    writeFileSync(join(site, 'index.php'), 'preserve');
    const options = { site, reset: true, listen: false, quiet: true };
    const adapter = createBaseAdapter({
      validateVersion(version) { throw new Error(`Invalid version ${version}`); },
    });
    await assert.rejects(startPlayground({ ...options, adapter, version: 'invalid' }), /Invalid version invalid/);
    for (const publicDir of ['../private', '/tmp', '.', 'public\\..']) {
      await assert.rejects(startPlayground({ ...options, adapter: createBaseAdapter({ publicDir }) }),
        (error) => error.code === 'invalid_path');
    }
    assert.equal(readFileSync(join(site, 'index.php'), 'utf8'), 'preserve');
  });

  it('validates required inputs and error paths in startPlayground, runBlueprintHeadless, buildSnapshot, and runCmsCli', async () => {
    await assert.rejects(() => startPlayground({ port: 0, quiet: true }), /A CMS adapter is required/);

    const adapter = createBaseAdapter();

    await assert.rejects(
      () => startPlayground({ adapter, phpVersion: '7.4', port: 0, quiet: true }),
      /does not support PHP 7\.4/
    );

    await assert.rejects(
      () => startPlayground({ adapter, autoMount: true, port: 0, quiet: true }),
      /does not support --auto-mount/
    );

    const adapterNoMatch = createBaseAdapter({ detectAutoMount: () => null });
    await assert.rejects(
      () => startPlayground({ adapter: adapterNoMatch, autoMount: '.', port: 0, quiet: true }),
      /Could not detect/
    );

    await assert.rejects(
      () => runBlueprintHeadless({ adapter, quiet: true }),
      /--blueprint file or URL is required/
    );

    await assert.rejects(
      () => buildSnapshot({ adapter, quiet: true }),
      /--output path .* is required/
    );

    await assert.rejects(
      () => runCmsCli({ adapter, quiet: true }),
      /does not define a CLI entrypoint/
    );
  });

  it('rejects invalid blueprint steps in bootSite before calling resolveBundle or booting PHP-WASM', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'cms-pg-preboot-bp-'));
    let bundleCalled = false;
    const bpPath = join(workDir, 'bad-bp.json');
    writeFileSync(bpPath, JSON.stringify({ steps: [{ step: 'unknownStep' }] }));

    const adapter = createBaseAdapter({
      async resolveBundle() {
        bundleCalled = true;
        return { version: '1.0' };
      },
    });

    try {
      await assert.rejects(
        () => runBlueprintHeadless({ adapter, blueprintSource: bpPath, quiet: true }),
        (err) => err.code === 'invalid_blueprint_step' && err.pointer === '/steps/0/step'
      );
      assert.equal(bundleCalled, false);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('serves adapter static assets for GET/HEAD and returns HTTP 500 when serveStatic throws', async () => {
    const adapter = createBaseAdapter({
      async serveStatic({ request }) {
        if (request.url === '/static/hello.txt') {
          return {
            status: 200,
            headers: { 'content-type': 'text/plain' },
            body: Buffer.from('static-body'),
          };
        }
        if (request.url === '/static/boom') {
          throw new Error('static failure');
        }
        return null;
      },
    });

    const instance = await startPlayground({ adapter, port: 0, quiet: true });
    try {
      const getStatic = await fetch(`${instance.url}/static/hello.txt`);
      assert.equal(getStatic.status, 200);
      assert.equal(await getStatic.text(), 'static-body');

      const headStatic = await fetch(`${instance.url}/static/hello.txt`, { method: 'HEAD' });
      assert.equal(headStatic.status, 200);
      assert.equal(await headStatic.text(), '');

      const boom = await fetch(`${instance.url}/static/boom`);
      assert.equal(boom.status, 500);
      assert.match(await boom.text(), /static failure/);
    } finally {
      await instance.close();
    }
  });

  it('runs runCmsCli against a mounted --site with --mount and captures stdout, stderr, and exitCode', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'cms-pg-srv-cli-'));
    const siteDir = join(workDir, 'site');
    const mountDir = join(workDir, 'extra');

    try {
      mkdirSync(siteDir, { recursive: true });
      mkdirSync(mountDir, { recursive: true });
      writeFileSync(join(mountDir, 'val.txt'), 'mounted-value');
      writeFileSync(
        join(siteDir, 'cli.php'),
        `<?php
        if (($argv[1] ?? '') === 'err') {
            fwrite(STDERR, 'bad arg');
            exit(7);
        }
        echo file_get_contents(__DIR__ . '/extra/val.txt') . '|' . ($argv[1] ?? '');
        `
      );

      const adapter = createBaseAdapter({
        cliEntrypoint: 'cli.php',
        async configure() {},
      });

      const ok = await runCmsCli({
        adapter,
        site: siteDir,
        args: ['ping'],
        mounts: [{ hostPath: mountDir, vfsPath: '/var/www/html/extra' }],
        quiet: true,
      });
      assert.equal(ok.exitCode, 0);
      assert.equal(ok.stdout, 'mounted-value|ping');

      const err = await runCmsCli({
        adapter,
        site: siteDir,
        args: ['err'],
        quiet: true,
      });
      assert.equal(err.exitCode, 7);
      assert.equal(err.stderr, 'bad arg');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('reuses the prepared site across runCmsCli calls and isolates Blueprint and CLI writes', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'cms-pg-cli-cache-'));
    const prevCacheDir = process.env.CMS_PLAYGROUND_CACHE_DIR;
    process.env.CMS_PLAYGROUND_CACHE_DIR = join(workDir, 'cache');
    let builds = 0;
    const adapter = createBaseAdapter({
      cliEntrypoint: 'cli.php',
      resolvePreparedHint: () => ({ version: '1.0', fingerprint: 'cli-v1' }),
      reconfigurePrepared() {},
      configure({ php, documentRoot }) {
        builds++;
        php.writeFile(`${documentRoot}/index.php`, '<?php echo "ready";');
        php.writeFile(`${documentRoot}/state.txt`, 'initial');
        php.writeFile(`${documentRoot}/cli.php`, `<?php
          echo file_get_contents('state.txt') . '|' . file_get_contents('extra/value.txt');
          if (file_put_contents('state.txt', 'modified by CLI') === false) exit(1);
        `);
      },
    });

    try {
      const mountDir = join(workDir, 'extra');
      mkdirSync(mountDir);
      writeFileSync(join(mountDir, 'value.txt'), 'mounted');
      const mounts = [{ hostPath: mountDir, vfsPath: '/var/www/html/extra' }];
      const blueprintSource = join(workDir, 'blueprint.json');
      writeFileSync(blueprintSource, JSON.stringify({
        steps: [{ step: 'writeFile', path: 'state.txt', data: 'blueprint' }],
      }));

      const first = await runCmsCli({ adapter, mounts, blueprintSource, quiet: true });
      assert.equal(first.exitCode, 0, first.stderr);
      assert.equal(first.stdout, 'blueprint|mounted');

      writeFileSync(join(mountDir, 'value.txt'), 'updated');
      const second = await runCmsCli({ adapter, mounts, quiet: true });
      assert.equal(second.exitCode, 0, second.stderr);
      assert.equal(second.stdout, 'initial|updated');
      assert.equal(builds, 1);

      const custom = await runCmsCli({ adapter, mountsBeforeInstall: mounts, quiet: true });
      assert.equal(custom.exitCode, 0, custom.stderr);
      assert.equal(custom.stdout, 'initial|updated');
      assert.equal(builds, 2, 'Pre-install mounts require a fresh install');
    } finally {
      if (prevCacheDir === undefined) {
        delete process.env.CMS_PLAYGROUND_CACHE_DIR;
      } else {
        process.env.CMS_PLAYGROUND_CACHE_DIR = prevCacheDir;
      }
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('enforces site directory locks and recovers stale locks', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'cms-pg-site-lock-'));
    try {
      writeFileSync(join(workDir, 'index.php'), '<?php echo "locked-site";');

      const adapter = createBaseAdapter({
        async configure() {},
      });

      const first = await startPlayground({
        adapter,
        site: workDir,
        port: 0,
        quiet: true,
      });

      try {
        // Lock file exists while running
        assert.equal(existsSync(join(workDir, '.cms-playground.lock')), true);

        // Second concurrent start on the same --site must fail with site_locked (CONFLICT)
        await assert.rejects(
          () => startPlayground({ adapter, site: workDir, port: 0, quiet: true }),
          (err) => err.code === 'site_locked' && err.exitCode === 30
        );
      } finally {
        await first.close();
      }

      // Lock file is cleaned up on close
      assert.equal(existsSync(join(workDir, '.cms-playground.lock')), false);

      // Stale lock from a dead PID is automatically recovered
      writeFileSync(
        join(workDir, '.cms-playground.lock'),
        JSON.stringify({ pid: 999999, cms: 'test', startedAt: '2020-01-01T00:00:00.000Z' })
      );

      const recovered = await startPlayground({
        adapter,
        site: workDir,
        port: 0,
        quiet: true,
      });
      await recovered.close();
      assert.equal(existsSync(join(workDir, '.cms-playground.lock')), false);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('validates and executes --site --reset with safety guardrails', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'cms-pg-site-reset-'));
    try {
      const adapter = createBaseAdapter({
        async configure({ php, documentRoot, site }) {
          assert.equal(site, null);
          php.writeFile(`${documentRoot}/index.php`, '<?php echo "fresh-install";');
        },
      });

      // --reset without --site must fail
      await assert.rejects(
        () => startPlayground({ adapter, reset: true, port: 0, quiet: true }),
        (err) => err.code === 'missing_option' && /--reset requires --site/.test(err.message)
      );

      // Non-empty non-site directory must be rejected
      const nonSiteDir = join(workDir, 'random-folder');
      mkdirSync(nonSiteDir, { recursive: true });
      writeFileSync(join(nonSiteDir, 'notes.txt'), 'keep me');
      await assert.rejects(
        () => startPlayground({ adapter, site: nonSiteDir, reset: true, port: 0, quiet: true }),
        (err) => err.code === 'unsafe_site_reset'
      );
      assert.equal(existsSync(join(nonSiteDir, 'notes.txt')), true);

      // Git repository directory must be rejected even if index.php exists
      const gitDir = join(workDir, 'git-repo');
      mkdirSync(join(gitDir, '.git'), { recursive: true });
      writeFileSync(join(gitDir, 'index.php'), '<?php echo "repo";');
      await assert.rejects(
        () => startPlayground({ adapter, site: gitDir, reset: true, port: 0, quiet: true }),
        (err) => err.code === 'unsafe_site_reset'
      );

      // Existing CMS site directory is cleanly wiped and re-initialized
      const cmsSiteDir = join(workDir, 'my-site');
      mkdirSync(cmsSiteDir, { recursive: true });
      writeFileSync(join(cmsSiteDir, 'index.php'), '<?php echo "stale";');
      writeFileSync(join(cmsSiteDir, 'stale-file.txt'), 'remove-me');

      const instance = await startPlayground({
        adapter,
        site: cmsSiteDir,
        reset: true,
        port: 0,
        quiet: true,
      });

      try {
        assert.equal(existsSync(join(cmsSiteDir, 'stale-file.txt')), false);
        assert.equal(existsSync(join(cmsSiteDir, '.cms-playground-site.json')), true);
        const res = await fetch(`${instance.url}/`);
        assert.equal(await res.text(), 'fresh-install');
      } finally {
        await instance.close();
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('executes instance.runCli against both --site and ephemeral instances (including CoW overlay)', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'cms-pg-inst-cli-'));
    const siteDir = join(workDir, 'site');
    const prevCacheDir = process.env.CMS_PLAYGROUND_CACHE_DIR;
    process.env.CMS_PLAYGROUND_CACHE_DIR = join(workDir, 'cache');

    const indexPhp = `<?php
$uri = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
if ($uri === '/write') {
  file_put_contents(__DIR__ . '/state.txt', 'from-http');
  echo 'wrote';
  exit;
}
if ($uri === '/read') {
  echo file_exists(__DIR__ . '/cli.txt') ? file_get_contents(__DIR__ . '/cli.txt') : 'missing';
  exit;
}
echo 'ok';
`;
    const cliPhp = `<?php
$state = file_exists(__DIR__ . '/state.txt') ? file_get_contents(__DIR__ . '/state.txt') : 'none';
file_put_contents(__DIR__ . '/cli.txt', $state . '|' . ($argv[1] ?? ''));
echo 'cli:' . $state . '|' . ($argv[1] ?? '');
`;

    try {
      // 1. Ephemeral instance without prepared cache
      const ephAdapter = createBaseAdapter({
        cliEntrypoint: 'cli.php',
        async configure({ php, documentRoot }) {
          php.writeFile(`${documentRoot}/index.php`, indexPhp);
          php.writeFile(`${documentRoot}/cli.php`, cliPhp);
        },
      });

      const ephInstance = await startPlayground({ adapter: ephAdapter, port: 0, quiet: true });
      try {
        assert.equal(await (await fetch(`${ephInstance.url}/write`)).text(), 'wrote');
        const cliOut = await ephInstance.runCli(['bump']);
        assert.equal(cliOut.exitCode, 0);
        assert.equal(cliOut.stdout, 'cli:from-http|bump');
        assert.equal(await (await fetch(`${ephInstance.url}/read`)).text(), 'from-http|bump');
      } finally {
        await ephInstance.close();
      }

      // 2. Ephemeral instance with CoW prepared-site overlay
      const cowAdapter = createBaseAdapter({
        name: 'test-cow-cli',
        cliEntrypoint: 'cli.php',
        resolvePreparedHint() {
          return { version: '1.0', fingerprint: 'test-cow-v1' };
        },
        async configure({ php, documentRoot }) {
          php.writeFile(`${documentRoot}/index.php`, indexPhp);
          php.writeFile(`${documentRoot}/cli.php`, cliPhp);
        },
        async reconfigurePrepared() {
          return { username: 'admin', password: 'secret' };
        },
      });

      const cowInstance = await startPlayground({ adapter: cowAdapter, port: 0, quiet: true });
      try {
        assert.equal(await (await fetch(`${cowInstance.url}/write`)).text(), 'wrote');
        const cowCliOut = await cowInstance.runCli(['cow']);
        assert.equal(cowCliOut.exitCode, 0);
        assert.equal(cowCliOut.stdout, 'cli:from-http|cow');
        assert.equal(await (await fetch(`${cowInstance.url}/read`)).text(), 'from-http|cow');
      } finally {
        await cowInstance.close();
      }

      // 3. Persistent --site instance (must not trigger site_locked)
      mkdirSync(siteDir, { recursive: true });
      writeFileSync(join(siteDir, 'index.php'), indexPhp);
      writeFileSync(join(siteDir, 'cli.php'), cliPhp);

      const siteAdapter = createBaseAdapter({
        cliEntrypoint: 'cli.php',
        async configure() {},
      });
      const siteInstance = await startPlayground({ adapter: siteAdapter, site: siteDir, port: 0, quiet: true });
      try {
        assert.equal(await (await fetch(`${siteInstance.url}/write`)).text(), 'wrote');
        const siteCliOut = await siteInstance.runCli(['site']);
        assert.equal(siteCliOut.exitCode, 0);
        assert.equal(siteCliOut.stdout, 'cli:from-http|site');
        assert.equal(await (await fetch(`${siteInstance.url}/read`)).text(), 'from-http|site');
      } finally {
        await siteInstance.close();
      }

      // 4. Adapter without cliEntrypoint rejects with unsupported_operation
      const noCliInstance = await startPlayground({ adapter: createBaseAdapter(), port: 0, quiet: true });
      try {
        await assert.rejects(
          () => noCliInstance.runCli(['help']),
          (err) => err.code === 'unsupported_operation'
        );
      } finally {
        await noCliInstance.close();
      }
    } finally {
      if (prevCacheDir === undefined) {
        delete process.env.CMS_PLAYGROUND_CACHE_DIR;
      } else {
        process.env.CMS_PLAYGROUND_CACHE_DIR = prevCacheDir;
      }
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('falls back to the next free port when autoPortFallback is true, and throws port_in_use otherwise', async () => {
    const blocker = http.createServer((_req, res) => res.end('busy'));
    await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
    const occupiedPort = blocker.address().port;

    try {
      const adapter = createBaseAdapter();

      await assert.rejects(
        () => startPlayground({ adapter, port: occupiedPort, autoPortFallback: false, quiet: true }),
        (err) => err.code === 'port_in_use' && err.exitCode === 30
      );

      const logs = [];
      const fallbackInstance = await startPlayground({
        adapter,
        port: occupiedPort,
        autoPortFallback: true,
        quiet: false,
        log: (msg) => logs.push(msg),
      });
      try {
        assert.notEqual(fallbackInstance.port, occupiedPort);
        assert.ok(fallbackInstance.port > 0);
        assert.ok(logs.some((line) => line.includes(String(occupiedPort)) && line.includes(String(fallbackInstance.port))));
        const res = await fetch(`${fallbackInstance.url}/`);
        assert.equal(res.status, 200);
      } finally {
        await fallbackInstance.close();
      }
    } finally {
      await new Promise((r) => {
        blocker.close(() => r());
        blocker.closeAllConnections?.();
      });
    }
  });

  it('serves GET /__login redirect and multi-value Set-Cookie when autoLogin is enabled', async () => {
    const noAutoLoginAdapter = createBaseAdapter();
    await assert.rejects(
      () => startPlayground({ adapter: noAutoLoginAdapter, autoLogin: true, port: 0, quiet: true }),
      (err) => err.code === 'unsupported_operation'
    );

    let capturedCreds = null;
    const autoLoginAdapter = createBaseAdapter({
      async autoLogin({ username, password, url }) {
        capturedCreds = { username, password, url };
        return {
          status: 302,
          location: '/administrator/',
          cookies: ['session_a=111; Path=/', 'session_b=222; Path=/; HttpOnly'],
        };
      },
    });

    const instance = await startPlayground({ adapter: autoLoginAdapter, autoLogin: true, port: 0, quiet: true });
    try {
      assert.equal(instance.loginUrl, `${instance.url}/__login`);

      const loginRes = await fetch(instance.loginUrl, { redirect: 'manual' });
      assert.equal(loginRes.status, 302);
      assert.equal(loginRes.headers.get('location'), '/administrator/');
      assert.deepEqual(loginRes.headers.getSetCookie(), [
        'session_a=111; Path=/',
        'session_b=222; Path=/; HttpOnly',
      ]);
      assert.equal(capturedCreds.username, instance.username);
      assert.equal(capturedCreds.password, instance.password);

      const methodRes = await fetch(instance.loginUrl, { method: 'POST', redirect: 'manual' });
      assert.equal(methodRes.status, 405);
    } finally {
      await instance.close();
    }
  });

  it('drains in-flight PHP requests cleanly on close() without aborting WASM', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'cms-pg-drain-'));
    try {
      writeFileSync(
        join(workDir, 'slow.php'),
        '<?php usleep(150000); file_put_contents(__DIR__ . "/finished.txt", "done"); echo "done";'
      );

      const adapter = createBaseAdapter({
        name: 'test-slow-close',
        async configure() {
          return { username: 'admin', password: 'secret' };
        },
      });

      const instance = await startPlayground({
        adapter,
        site: workDir,
        port: 0,
        quiet: true,
      });

      const pendingFetch = fetch(`${instance.url}/slow.php`).catch(() => null);
      await new Promise((r) => setTimeout(r, 30));
      await assert.doesNotReject(() => instance.close());
      await pendingFetch;

      assert.equal(readFileSync(join(workDir, 'finished.txt'), 'utf8'), 'done');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('passes the cached credentials to reconfigurePrepared and returns the ones it answers', async () => {
    const cacheRoot = mkdtempSync(join(tmpdir(), 'cms-pg-prepared-creds-'));
    const prevCacheDir = process.env.CMS_PLAYGROUND_CACHE_DIR;
    process.env.CMS_PLAYGROUND_CACHE_DIR = cacheRoot;
    const received = [];
    let builds = 0;
    let answer;
    const adapter = createBaseAdapter({
      name: 'test-prepared-creds',
      resolvePreparedHint: () => ({ version: '1.0', fingerprint: 'v1' }),
      configure({ php, documentRoot }) {
        builds++;
        php.writeFile(`${documentRoot}/index.php`, '<?php echo "hello";');
        return { username: 'editor', password: 'cached' };
      },
      reconfigurePrepared({ password, preparedCredentials, preparedUrl }) {
        received.push({ password, preparedCredentials, preparedUrl });
        return answer;
      },
    });
    const boot = async (reply) => {
      answer = reply;
      const instance = await startPlayground({ adapter, listen: false, quiet: true });
      await instance.close();
      return [instance.username, instance.password];
    };
    try {
      const rotated = { username: 'rotated', password: 'updated' };
      assert.deepEqual(await boot(rotated), ['rotated', 'updated']);
      assert.deepEqual(await boot(rotated), ['rotated', 'updated']);
      assert.deepEqual(await boot(undefined), ['editor', 'cached']);
      assert.deepEqual(await boot({ password: 'updated' }), ['editor', 'updated']);
      const cached = {
        password: 'cached',
        preparedCredentials: { username: 'editor', password: 'cached' },
        preparedUrl: 'http://127.0.0.1:8790',
      };
      assert.deepEqual(received, [cached, cached, cached, cached]);

      // Metadata without credentials: the adapter gets a new password to set.
      const [metaFile] = readdirSync(cacheRoot, { recursive: true }).filter((file) => file.endsWith(PREPARED_META_FILE));
      const { credentials, preparedUrl, ...meta } = JSON.parse(readFileSync(join(cacheRoot, metaFile), 'utf8'));
      writeFileSync(join(cacheRoot, metaFile), JSON.stringify(meta));
      const [username, password] = await boot(undefined);
      assert.deepEqual(received.at(-1), { password, preparedCredentials: null, preparedUrl });
      assert.equal(username, 'admin');
      assert.match(password, /^[a-zA-Z0-9]{12}$/);
      assert.equal(builds, 1);
    } finally {
      if (prevCacheDir === undefined) {
        delete process.env.CMS_PLAYGROUND_CACHE_DIR;
      } else {
        process.env.CMS_PLAYGROUND_CACHE_DIR = prevCacheDir;
      }
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  it('answers /__login with 400 when the site has no known password', async () => {
    for (const password of ['', '(unchanged)']) {
      const instance = await startPlayground({
        adapter: createBaseAdapter({
          configure: () => ({ username: 'admin', password }),
          autoLogin: () => assert.fail('autoLogin must not run without a password'),
        }),
        autoLogin: true,
        port: 0,
        quiet: true,
      });
      try {
        assert.equal(instance.loginUrl, null);
        assert.equal((await fetch(`${instance.url}/__login`)).status, 400);
      } finally {
        await instance.close();
      }
    }
  });
});
