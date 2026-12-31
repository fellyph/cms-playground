// End-to-end CLI tests for @cms-playground/cli using real spawned child processes
// and lightweight local site fixtures (fast, offline, deterministic).
// Modeled on @wp-playground/cli's run-cli.spec.ts, cli.spec.ts, and mounts.spec.ts.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  CLI_BIN,
  createMockJoomlaSite,
  createMockWordPressSite,
  createTempDir,
  getFreePort,
  runCliProcess,
  startCliServer,
} from './helpers.mjs';

function assertStoppedCleanly(exit, signal) {
  if (process.platform === 'win32') {
    assert.ok(
      exit.code === 0 || exit.signal === signal,
      `Expected exit code 0 or signal ${signal} on Windows, got code=${exit.code} signal=${exit.signal}`
    );
  } else {
    assert.equal(exit.code, 0);
  }
}

describe('CLI E2E: start command, routing & signal handling', () => {
  it('starts a Joomla site, serves SEF routes and 404s, and exits cleanly on SIGTERM', async (t) => {
    const tmp = createTempDir('e2e-joomla-start-');
    try {
      createMockJoomlaSite(tmp.dir);
      const port = await getFreePort();
      const server = await startCliServer([
        '--joomla',
        `--site=${tmp.dir}`,
        `--port=${port}`,
        '--php=8.4',
      ]);

      try {
        assert.equal(server.url, `http://127.0.0.1:${port}`);
        assert.equal(server.adminUrl, `http://127.0.0.1:${port}/administrator/`);
        assert.equal(server.username, 'admin');

        const homeRes = await fetch(`${server.url}/`);
        assert.equal(homeRes.status, 200);
        const home = await homeRes.json();
        assert.equal(home.cms, 'joomla-fixture');
        assert.equal(home.php, '8.4');
        assert.equal(home.live_site, server.url);
        assert.equal(home.pdo_sqlite, true);
        assert.equal(home.zip, true);

        // Site SEF URLs route to /index.php
        const sefRes = await fetch(`${server.url}/about-us`);
        assert.equal(sefRes.status, 200);
        const sef = await sefRes.json();
        assert.equal(sef.uri, '/about-us');

        // Missing /administrator/* returns 404
        const missingAdmin = await fetch(`${server.url}/administrator/does-not-exist`);
        assert.equal(missingAdmin.status, 404);
      } finally {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const kill = t.mock.method(server.child, 'kill');
        const timeoutMs = 15_000;
        const exit = await server.stop('SIGTERM', timeoutMs);
        assertStoppedCleanly(exit, 'SIGTERM');

        // A successful shutdown must cancel the fallback SIGKILL.
        t.mock.timers.tick(timeoutMs);
        assert.deepEqual(kill.mock.calls.map((call) => call.arguments[0]), ['SIGTERM']);
      }
    } finally {
      tmp.cleanup();
    }
  });

  it('starts a WordPress site, routes non-PHP URLs to /index.php, and exits cleanly on SIGINT', async () => {
    const tmp = createTempDir('e2e-wp-start-');
    try {
      createMockWordPressSite(tmp.dir);
      const port = await getFreePort();
      const server = await startCliServer([
        '--wp',
        `--site=${tmp.dir}`,
        `--port=${port}`,
        '--php=8.3',
      ]);

      try {
        assert.equal(server.adminUrl, `http://127.0.0.1:${port}/wp-admin/`);

        const postRes = await fetch(`${server.url}/hello-world/`);
        assert.equal(postRes.status, 200);
        const post = await postRes.json();
        assert.equal(post.cms, 'wp-fixture');
        assert.equal(post.php, '8.3');
        assert.equal(post.uri, '/hello-world/');
        assert.equal(post.pdo_sqlite, true);

        // Missing .php files return 404
        const missingPhp = await fetch(`${server.url}/nonexistent.php`);
        assert.equal(missingPhp.status, 404);
      } finally {
        const exit = await server.stop('SIGINT');
        assertStoppedCleanly(exit, 'SIGINT');
      }
    } finally {
      tmp.cleanup();
    }
  });
});

describe('CLI E2E: mounts and verbosity', () => {
  it('mounts a host directory with --mount and reflects live edits without restarting', async () => {
    const tmp = createTempDir('e2e-mount-');
    try {
      const siteDir = join(tmp.dir, 'site');
      const mountDir = join(tmp.dir, 'extra');
      mkdirSync(siteDir, { recursive: true });
      mkdirSync(mountDir, { recursive: true });

      createMockWordPressSite(siteDir);
      writeFileSync(join(mountDir, 'info.php'), '<?php echo "version-1";');

      const port = await getFreePort();
      const server = await startCliServer([
        '--wp',
        `--site=${siteDir}`,
        `--port=${port}`,
        `--mount=${mountDir}:/var/www/html/mounted`,
        '--verbosity=debug',
      ]);

      try {
        assert.match(server.getStdout(), /Mounting 1 directory/);

        const res1 = await fetch(`${server.url}/mounted/info.php`);
        assert.equal(res1.status, 200);
        assert.equal(await res1.text(), 'version-1');

        // Edit file on host filesystem and confirm live visibility inside PHP-WASM
        writeFileSync(join(mountDir, 'info.php'), '<?php echo "version-2";');
        const res2 = await fetch(`${server.url}/mounted/info.php`);
        assert.equal(res2.status, 200);
        assert.equal(await res2.text(), 'version-2');
      } finally {
        await server.stop('SIGTERM');
      }
    } finally {
      tmp.cleanup();
    }
  });

  it('suppresses the startup banner when starting with --quiet and exits cleanly on SIGTERM', async () => {
    const tmp = createTempDir('e2e-start-quiet-');
    try {
      createMockWordPressSite(tmp.dir);
      const port = await getFreePort();
      const child = spawn(
        process.execPath,
        [CLI_BIN, 'start', '--wp', `--site=${tmp.dir}`, `--port=${port}`, '--quiet'],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });

      const exitPromise = new Promise((resolveExit) => {
        child.once('exit', (code, signal) => resolveExit({ code, signal }));
      });

      try {
        // Poll until HTTP server responds 200
        let ok = false;
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          try {
            const res = await fetch(`http://127.0.0.1:${port}/`);
            if (res.status === 200) {
              ok = true;
              break;
            }
          } catch {}
          await new Promise((r) => setTimeout(r, 100));
        }

        assert.equal(ok, true, `Server did not become ready. STDERR:\n${stderr}`);
        assert.equal(stdout, '', `Expected empty stdout in --quiet mode, got:\n${stdout}`);
      } finally {
        child.kill('SIGTERM');
        const exit = await exitPromise;
        assertStoppedCleanly(exit, 'SIGTERM');
      }
    } finally {
      tmp.cleanup();
    }
  });
});

describe('CLI E2E: run-blueprint, start --blueprint, and build-snapshot', () => {
  it('runs a Joomla blueprint headlessly (core + setGlobalConfig) and persists changes to --site', async () => {
    const tmp = createTempDir('e2e-joomla-bp-');
    try {
      const siteDir = join(tmp.dir, 'site');
      mkdirSync(siteDir, { recursive: true });
      createMockJoomlaSite(siteDir);

      const bpPath = join(tmp.dir, 'blueprint.json');
      writeFileSync(
        bpPath,
        JSON.stringify({
          steps: [
            { step: 'mkdir', path: 'generated' },
            { step: 'writeFile', path: 'generated/hello.txt', data: 'from-blueprint' },
            {
              step: 'runPHP',
              code: 'file_put_contents("generated/php.txt", file_get_contents("generated/hello.txt") . ":ok");',
            },
            {
              step: 'setGlobalConfig',
              values: { sitename: 'E2E Joomla Site', debug: true },
            },
          ],
        })
      );

      const res = await runCliProcess([
        'run-blueprint',
        '--joomla',
        `--site=${siteDir}`,
        `--blueprint=${bpPath}`,
      ]);

      assert.equal(res.exitCode, 0, res.stderr);
      assert.match(res.stdout, /Ran 4 blueprint step\(s\) on Joomla/);
      assert.equal(readFileSync(join(siteDir, 'generated', 'php.txt'), 'utf8'), 'from-blueprint:ok');

      const config = readFileSync(join(siteDir, 'configuration.php'), 'utf8');
      assert.match(config, /public \$sitename = 'E2E Joomla Site';/);
      assert.match(config, /public \$debug = true;/);
    } finally {
      tmp.cleanup();
    }
  });

  it('validates run-blueprint --dry-run offline and fails with exit code 2 + pointer on invalid steps', async () => {
    const tmp = createTempDir('e2e-bp-dry-run-');
    try {
      const validBp = join(tmp.dir, 'valid.json');
      writeFileSync(
        validBp,
        JSON.stringify({
          steps: [{ step: 'setGlobalConfig', values: { sitename: 'Dry Run Site' } }],
        })
      );

      const okRes = await runCliProcess(['run-blueprint', '--joomla', `--blueprint=${validBp}`, '--dry-run', '--json']);
      assert.equal(okRes.exitCode, 0, okRes.stderr);
      const okPayload = JSON.parse(okRes.stdout);
      assert.equal(okPayload.data.dryRun, true);
      assert.equal(okPayload.data.valid, true);
      assert.equal(okPayload.data.stepsCount, 1);

      const badBp = join(tmp.dir, 'bad.json');
      writeFileSync(badBp, JSON.stringify({ steps: [{ step: 'nopeStep' }] }));
      const badRes = await runCliProcess(['run-blueprint', '--joomla', `--blueprint=${badBp}`, '--dry-run', '--json']);
      assert.equal(badRes.exitCode, 2);
      const badPayload = JSON.parse(badRes.stderr);
      assert.equal(badPayload.error.code, 'invalid_blueprint_step');
      assert.equal(badPayload.error.pointer, '/steps/0/step');
    } finally {
      tmp.cleanup();
    }
  });

  it('starts WordPress with --blueprint (defineWpConfigConsts) and serves the configured constant', async () => {
    const tmp = createTempDir('e2e-wp-bp-');
    try {
      const siteDir = join(tmp.dir, 'site');
      mkdirSync(siteDir, { recursive: true });
      createMockWordPressSite(siteDir);

      const bpPath = join(tmp.dir, 'wp-blueprint.json');
      writeFileSync(
        bpPath,
        JSON.stringify({
          steps: [
            {
              step: 'defineWpConfigConsts',
              consts: { E2E_CUSTOM_CONST: 'hello-from-blueprint' },
            },
          ],
        })
      );

      const port = await getFreePort();
      const server = await startCliServer([
        '--wp',
        `--site=${siteDir}`,
        `--port=${port}`,
        `--blueprint=${bpPath}`,
      ]);

      try {
        const res = await fetch(`${server.url}/`);
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.custom_const, 'hello-from-blueprint');
      } finally {
        await server.stop('SIGTERM');
      }
    } finally {
      tmp.cleanup();
    }
  });

  it('exports a valid .zip snapshot with build-snapshot and --mount-before-install', async () => {
    const tmp = createTempDir('e2e-snapshot-');
    try {
      const siteDir = join(tmp.dir, 'site');
      const preMountDir = join(tmp.dir, 'pre-mount');
      const bpPath = join(tmp.dir, 'bp.json');
      const outZip = join(tmp.dir, 'dist', 'snapshot.zip');

      mkdirSync(siteDir, { recursive: true });
      mkdirSync(preMountDir, { recursive: true });
      createMockWordPressSite(siteDir);
      writeFileSync(join(preMountDir, 'pre.txt'), 'pre-install-marker');
      writeFileSync(
        bpPath,
        JSON.stringify({
          steps: [{ step: 'writeFile', path: 'snap-marker.txt', data: 'snapshot-ok' }],
        })
      );

      const res = await runCliProcess([
        'build-snapshot',
        '--wp',
        `--site=${siteDir}`,
        `--mount-before-install=${preMountDir}:/var/www/html/pre`,
        `--blueprint=${bpPath}`,
        `--output=${outZip}`,
      ]);

      assert.equal(res.exitCode, 0, res.stderr);
      assert.match(res.stdout, /Snapshot written to/);
      assert.equal(existsSync(outZip), true);

      const zipBytes = readFileSync(outZip);
      // ZIP local file header signature PK\x03\x04
      assert.deepEqual(Array.from(zipBytes.subarray(0, 4)), [0x50, 0x4b, 0x03, 0x04]);
      assert.ok(zipBytes.includes(Buffer.from('snap-marker.txt')));
      assert.ok(zipBytes.includes(Buffer.from('pre.txt')));
    } finally {
      tmp.cleanup();
    }
  });
});

describe('CLI E2E: native CMS CLI passthrough', () => {
  it('forwards arguments and exit codes through `cms-playground cli --joomla`', async () => {
    const tmp = createTempDir('e2e-joomla-cli-');
    try {
      createMockJoomlaSite(tmp.dir);

      const okRes = await runCliProcess([
        'cli',
        '--joomla',
        `--site=${tmp.dir}`,
        '--quiet',
        '--',
        'user:list',
        '--format=json',
      ]);

      assert.equal(okRes.exitCode, 0, okRes.stderr);
      const parsed = JSON.parse(okRes.stdout.trim());
      assert.equal(parsed.entrypoint, 'cli/joomla.php');
      assert.deepEqual(parsed.args, ['user:list', '--format=json']);

      const failRes = await runCliProcess([
        'cli',
        '--joomla',
        `--site=${tmp.dir}`,
        '--quiet',
        '--',
        'fail',
      ]);

      assert.equal(failRes.exitCode, 42);
      assert.match(failRes.stderr, /simulated cli error/);
    } finally {
      tmp.cleanup();
    }
  });
});

describe('CLI E2E: error handling', () => {
  it('exits non-zero with a human-readable stderr message on invalid invocation', async () => {
    const missingCms = await runCliProcess(['start']);
    assert.notEqual(missingCms.exitCode, 0);
    assert.match(missingCms.stderr, /Missing CMS flag/);
  });
});

describe('CLI E2E: setup agent', () => {
  it('supports --dry-run and installs bundled skill + project MCP config with -y --project', async () => {
    const tmp = createTempDir('e2e-setup-agent-');
    try {
      const homeDir = join(tmp.dir, 'home');
      const projectDir = join(tmp.dir, 'project');
      mkdirSync(join(homeDir, '.claude'), { recursive: true });
      mkdirSync(projectDir, { recursive: true });

      const dryRun = await runCliProcess(['setup', 'agent', '--project', '--dry-run'], {
        cwd: projectDir,
        env: { HOME: homeDir, USERPROFILE: homeDir },
      });

      assert.equal(dryRun.exitCode, 0, dryRun.stderr);
      assert.match(dryRun.stdout, /\[dry-run\]/);
      assert.equal(existsSync(join(projectDir, '.mcp.json')), false);

      const applied = await runCliProcess(['setup', 'agent', '-y', '--project'], {
        cwd: projectDir,
        env: { HOME: homeDir, USERPROFILE: homeDir },
      });

      assert.equal(applied.exitCode, 0, applied.stderr);
      assert.equal(existsSync(join(projectDir, '.claude', 'skills', 'cms-playground', 'SKILL.md')), true);

      const mcp = JSON.parse(readFileSync(join(projectDir, '.mcp.json'), 'utf8'));
      assert.deepEqual(mcp.mcpServers['cms-playground'], {
        command: 'npx',
        args: ['-y', '@cms-playground/cli', 'mcp'],
      });
    } finally {
      tmp.cleanup();
    }
  });
});

describe('CLI E2E: --json receipts, agent mode, --cwd, and classified exit codes', () => {
  it('emits { data } JSON receipts for list, run-blueprint, build-snapshot, and cli with --cwd', async () => {
    const listRes = await runCliProcess(['list', '--json']);
    assert.equal(listRes.exitCode, 0, listRes.stderr);
    const listPayload = JSON.parse(listRes.stdout.trim());
    assert.ok(Array.isArray(listPayload.data.adapters));
    assert.ok(listPayload.data.adapters.some((a) => a.name === 'joomla'));

    // Agent mode via CMS_PLAYGROUND_AGENT=1 and CI=1 enables --json automatically
    for (const agentEnv of [{ CMS_PLAYGROUND_AGENT: '1' }, { CI: '1' }]) {
      const agentRes = await runCliProcess(['list'], { env: agentEnv });
      assert.equal(agentRes.exitCode, 0, agentRes.stderr);
      const agentPayload = JSON.parse(agentRes.stdout.trim());
      assert.ok(Array.isArray(agentPayload.data.adapters));
    }

    const tmp = createTempDir('e2e-json-cwd-');
    try {
      const siteDir = join(tmp.dir, 'site');
      const mountDir = join(tmp.dir, 'extra');
      mkdirSync(siteDir, { recursive: true });
      mkdirSync(mountDir, { recursive: true });
      createMockJoomlaSite(siteDir);
      writeFileSync(join(mountDir, 'marker.txt'), 'mounted');
      writeFileSync(
        join(tmp.dir, 'bp.json'),
        JSON.stringify({
          steps: [{ step: 'writeFile', path: 'json-check.txt', data: 'ok' }],
        })
      );

      // run-blueprint with --cwd and --json
      const bpRes = await runCliProcess([
        'run-blueprint',
        '--joomla',
        '--site=./site',
        '--blueprint=./bp.json',
        '--mount=./extra:/var/www/html/extra',
        `--cwd=${tmp.dir}`,
        '--json',
      ]);
      assert.equal(bpRes.exitCode, 0, bpRes.stderr);
      const bpPayload = JSON.parse(bpRes.stdout.trim());
      assert.equal(bpPayload.data.cms, 'joomla');
      assert.equal(bpPayload.data.stepsRun, 1);
      assert.equal(bpPayload.data.mounts.length, 1);
      assert.equal(bpPayload.data.mounts[0].vfsPath, '/var/www/html/extra');

      // build-snapshot with --cwd and --json
      const snapRes = await runCliProcess([
        'build-snapshot',
        '--joomla',
        '--site=./site',
        '--output=./out/snap.zip',
        `--cwd=${tmp.dir}`,
        '--json',
      ]);
      assert.equal(snapRes.exitCode, 0, snapRes.stderr);
      const snapPayload = JSON.parse(snapRes.stdout.trim());
      assert.equal(snapPayload.data.cms, 'joomla');
      assert.equal(snapPayload.data.outputPath, join(tmp.dir, 'out', 'snap.zip'));
      assert.ok(snapPayload.data.bytes > 0);
      assert.equal(existsSync(join(tmp.dir, 'out', 'snap.zip')), true);

      // cli with --cwd and --json
      const cliRes = await runCliProcess([
        'cli',
        '--joomla',
        '--site=./site',
        `--cwd=${tmp.dir}`,
        '--json',
        '--',
        'user:list',
      ]);
      assert.equal(cliRes.exitCode, 0, cliRes.stderr);
      const cliPayload = JSON.parse(cliRes.stdout.trim());
      assert.equal(cliPayload.data.cms, 'joomla');
      assert.equal(cliPayload.data.exitCode, 0);
      assert.equal(JSON.parse(cliPayload.data.stdout.trim()).entrypoint, 'cli/joomla.php');
    } finally {
      tmp.cleanup();
    }
  });

  it('emits a single JSON ready-receipt on stdout for start --json and serves HTTP', async () => {
    const tmp = createTempDir('e2e-start-json-');
    try {
      createMockWordPressSite(tmp.dir);
      const readyFile = join(tmp.dir, 'ready.json');
      const remote = pathToFileURL(join(tmp.dir, 'remote')).href;
      const mount = `--remote-mount=${remote}?claimToken=marker-one&claim-token=marker-two&token=marker-three#dev`;
      const child = spawn(
        process.execPath,
        [CLI_BIN, 'start', '--wp', `--site=${tmp.dir}`, '--port=0', '--json', mount, `--ready-file=${readyFile}`],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );

      let stdout = '';
      let stderr = '';
      const exitPromise = new Promise((resolveExit) => {
        child.once('exit', (code, signal) => resolveExit({ code, signal }));
      });

      const receipt = await new Promise((resolveReady, rejectReady) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          rejectReady(new Error(`Timed out waiting for JSON ready-receipt.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
        }, 30_000);

        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
          const trimmed = stdout.trim();
          if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
            try {
              const parsed = JSON.parse(trimmed);
              clearTimeout(timer);
              resolveReady(parsed);
            } catch {}
          }
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8');
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          rejectReady(new Error(`Exited early (${code}). STDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
        });
      });

      try {
        assert.equal(receipt.data.cms, 'wp');
        assert.match(receipt.data.url, /^http:\/\/127\.0\.0\.1:\d+$/);
        assert.equal(receipt.data.adminUrl, `${receipt.data.url}/wp-admin/`);
        assert.equal(receipt.data.username, 'admin');
        assert.ok(typeof receipt.data.password === 'string' && receipt.data.password.length > 0);
        assert.equal(receipt.data.pid, child.pid);
        assert.ok(Array.isArray(receipt.data.mounts));
        const status = await (await fetch(receipt.data.syncUrl)).text();
        const ready = readFileSync(readyFile, 'utf8');
        assert.equal(receipt.data.remoteMount.location.branch, 'dev');
        assert.deepEqual(JSON.parse(ready).remoteMount, receipt.data.remoteMount);
        assert.equal(JSON.parse(status).location.branch, 'dev');
        assert.doesNotMatch(stdout + stderr + ready + status, /marker-/);

        const res = await fetch(`${receipt.data.url}/`);
        assert.equal(res.status, 200);
        // Ensure HTTP request did not pollute stdout in --json mode
        assert.equal(stdout.trim().split('\n').length, 1);
      } finally {
        child.kill('SIGTERM');
        const exit = await exitPromise;
        assertStoppedCleanly(exit, 'SIGTERM');
      }
      const sync = await runCliProcess(['sync', '--wp', `--site=${tmp.dir}`, mount, '--direction=push']);
      assert.equal(sync.exitCode, 0, sync.stderr);
      assert.match(sync.stdout, /remote#dev/);
      assert.doesNotMatch(sync.stdout + sync.stderr, /marker-/);
    } finally {
      tmp.cleanup();
    }
  });

  for (const mode of ['--quiet', '--json']) {
    it(`reports a failed --sync-on-exit in ${mode} mode and preserves local edits`, {
      skip: process.platform === 'win32' && 'Windows terminates a child on SIGTERM without running JS handlers',
    }, async (t) => {
      const tmp = createTempDir('e2e-shutdown-');
      t.after(tmp.cleanup);
      const site = join(tmp.dir, 'site');
      const ready = join(tmp.dir, 'ready.json');
      const mount = `--remote-mount=${pathToFileURL(join(tmp.dir, 'store')).href}`;
      mkdirSync(site);
      createMockWordPressSite(site);
      const child = spawn(process.execPath, [
        CLI_BIN, 'start', '--wp', `--site=${site}`, '--port=0', mount,
        '--sync-on-exit', `--ready-file=${ready}`, mode,
      ], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      const exited = new Promise((resolve) => child.once('close', resolve));
      t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
      const deadline = Date.now() + 15000;
      while (!existsSync(ready) && child.exitCode === null && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(existsSync(ready), stderr);
      writeFileSync(join(site, 'wp-config.php'), 'unsynced edit');
      const writer = join(tmp.dir, 'writer');
      mkdirSync(writer);
      writeFileSync(join(writer, 'wp-config.php'), 'remote edit');
      const push = await runCliProcess(['sync', '--wp', `--site=${writer}`, mount, '--direction=push']);
      assert.equal(push.exitCode, 0, push.stderr);
      child.kill('SIGTERM');
      assert.equal(await exited, 30, stderr);
      if (mode === '--json') {
        const { error } = JSON.parse(stderr);
        assert.equal(error.code, 'remote_conflict');
        assert.equal(error.recoveryPath, site);
      } else {
        assert.ok(stderr.includes(site), stderr);
      }
      assert.equal(readFileSync(join(site, 'wp-config.php'), 'utf8'), 'unsynced edit');
      assert.equal(existsSync(join(site, '.cms-playground.lock')), false);
      assert.equal(existsSync(ready), false);
    });
  }

  it('supports --port=0 with atomic --ready-file=<path> receipt and removes ready file on shutdown', async () => {
    const tmp = createTempDir('e2e-ready-file-');
    try {
      const siteDir = join(tmp.dir, 'site');
      const readyFile = join(tmp.dir, 'receipts', 'ready.json');
      mkdirSync(siteDir, { recursive: true });
      createMockJoomlaSite(siteDir);

      const child = spawn(
        process.execPath,
        [CLI_BIN, 'start', '--joomla', `--site=${siteDir}`, '--port=0', `--ready-file=${readyFile}`, '--quiet'],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );

      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });

      const exitPromise = new Promise((resolveExit) => {
        child.once('exit', (code, signal) => resolveExit({ code, signal }));
      });

      let exit = null;
      try {
        let receipt = null;
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          if (existsSync(readyFile)) {
            receipt = JSON.parse(readFileSync(readyFile, 'utf8'));
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }

        assert.ok(receipt, `Expected ready-file ${readyFile} to be written. STDERR:\n${stderr}`);
        assert.equal(receipt.cms, 'joomla');
        assert.ok(Number.isInteger(receipt.port) && receipt.port > 0);
        assert.equal(receipt.host, '127.0.0.1');
        assert.equal(receipt.url, `http://127.0.0.1:${receipt.port}`);
        assert.equal(receipt.adminUrl, `${receipt.url}/administrator/`);
        assert.equal(receipt.pid, child.pid);

        const res = await fetch(`${receipt.url}/`);
        assert.equal(res.status, 200);
        assert.equal((await res.json()).cms, 'joomla-fixture');
      } finally {
        child.kill('SIGTERM');
        exit = await exitPromise;
        assertStoppedCleanly(exit, 'SIGTERM');
      }

      if (process.platform !== 'win32' || exit?.code === 0) {
        assert.equal(existsSync(readyFile), false, 'Expected ready-file to be cleaned up on graceful shutdown');
      }
    } finally {
      tmp.cleanup();
    }
  });

  it('emits structured JSON errors on stderr with classified exit codes (2, 20, 30, 40)', async () => {
    // Exit 2: validation error on unknown flag
    const badFlag = await runCliProcess(['start', '--joomla', '--nope', '--json']);
    assert.equal(badFlag.exitCode, 2);
    assert.equal(badFlag.stdout.trim(), '');
    const badFlagErr = JSON.parse(badFlag.stderr.trim());
    assert.equal(badFlagErr.error.code, 'invalid_option');
    assert.equal(badFlagErr.error.retryable, false);
    assert.ok(Array.isArray(badFlagErr.error.suggestions));

    // Exit 2: Blueprint validation failure with RFC 6901 pointer
    const tmp = createTempDir('e2e-json-errors-');
    try {
      createMockWordPressSite(tmp.dir);
      const badBp = join(tmp.dir, 'bad-bp.json');
      writeFileSync(
        badBp,
        JSON.stringify({
          steps: [
            { step: 'mkdir', path: 'ok' },
            { step: 'nonExistentStep', plugin: 'demo' },
          ],
        })
      );

      const bpErrRes = await runCliProcess([
        'run-blueprint',
        '--wp',
        `--site=${tmp.dir}`,
        `--blueprint=${badBp}`,
        '--json',
      ]);
      assert.equal(bpErrRes.exitCode, 2);
      assert.equal(bpErrRes.stdout.trim(), '');
      const bpErr = JSON.parse(bpErrRes.stderr.trim());
      assert.equal(bpErr.error.code, 'invalid_blueprint_step');
      assert.equal(bpErr.error.pointer, '/steps/1/step');

      // Exit 20: missing --site
      const missingSite = await runCliProcess(
        ['run-blueprint', '--wp', '--site=/nonexistent-dir-99999', `--blueprint=${badBp}`],
        { env: { CMS_PLAYGROUND_AGENT: '1' } }
      );
      assert.equal(missingSite.exitCode, 20);
      const missingSiteErr = JSON.parse(missingSite.stderr.trim());
      assert.equal(missingSiteErr.error.code, 'site_not_found');

      // Exit 20: missing --blueprint
      const missingBp = await runCliProcess([
        'run-blueprint',
        '--wp',
        `--site=${tmp.dir}`,
        '--blueprint=/nonexistent-bp-99999.json',
        '--json',
      ]);
      assert.equal(missingBp.exitCode, 20);
      assert.equal(JSON.parse(missingBp.stderr.trim()).error.code, 'blueprint_not_found');

      // Exit 30: port_in_use with runnable recovery command
      const blocker = net.createServer();
      await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
      const busyPort = blocker.address().port;
      try {
        const conflictRes = await runCliProcess([
          'start',
          '--wp',
          `--site=${tmp.dir}`,
          `--port=${busyPort}`,
          '--json',
        ]);
        assert.equal(conflictRes.exitCode, 30);
        const conflictErr = JSON.parse(conflictRes.stderr.trim());
        assert.equal(conflictErr.error.code, 'port_in_use');
        assert.equal(conflictErr.error.retryable, false);
        assert.equal(conflictErr.error.recovery, 'cms-playground start --wp --port=0');
      } finally {
        await new Promise((r) => blocker.close(r));
      }

      // Exit 40: retryable network error (HTTP 500 blueprint fetch)
      const failServer = http.createServer((_req, res) => {
        res.statusCode = 500;
        res.end('server error');
      });
      await new Promise((r) => failServer.listen(0, '127.0.0.1', r));
      const failPort = failServer.address().port;
      try {
        const netRes = await runCliProcess([
          'run-blueprint',
          '--wp',
          `--site=${tmp.dir}`,
          `--blueprint=http://127.0.0.1:${failPort}/bp.json`,
          '--json',
        ]);
        assert.equal(netRes.exitCode, 40);
        const netErr = JSON.parse(netRes.stderr.trim());
        assert.equal(netErr.error.code, 'blueprint_fetch_failed');
        assert.equal(netErr.error.retryable, true);
      } finally {
        await new Promise((r) => failServer.close(r));
      }
    } finally {
      tmp.cleanup();
    }
  });
});

describe('CLI E2E: local stdio MCP server (cms-playground mcp)', () => {
  it('speaks MCP JSON-RPC over stdio, runs real PHP-WASM tools, and cleans up on stdin close', async () => {
    const tmp = createTempDir('e2e-mcp-');
    try {
      createMockJoomlaSite(tmp.dir);

      const child = spawn(process.execPath, [CLI_BIN, 'mcp'], {
        env: { ...process.env, CMS_PLAYGROUND_AGENT: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const pending = new Map();
      let buffer = '';
      let stderr = '';

      child.stdout.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          const resolver = pending.get(msg.id);
          if (resolver) {
            pending.delete(msg.id);
            resolver(msg);
          }
        }
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });

      const sendRequest = (id, method, params = {}) =>
        new Promise((resolveReq, rejectReq) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            rejectReq(new Error(`MCP request ${method} timed out. STDERR:\n${stderr}`));
          }, 30_000);
          pending.set(id, (msg) => {
            clearTimeout(timer);
            resolveReq(msg);
          });
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });

      const exitPromise = new Promise((resolveExit) => {
        child.once('exit', (code, signal) => resolveExit({ code, signal }));
      });

      let startedUrl = null;
      try {
        const init = await sendRequest(1, 'initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'e2e-client', version: '1.0.0' },
        });
        assert.equal(init.result.serverInfo.name, 'cms-playground');

        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

        const toolsRes = await sendRequest(2, 'tools/list');
        assert.equal(toolsRes.result.tools.length, 10);

        const listEmptyRes = await sendRequest(21, 'tools/call', {
          name: 'list_playgrounds',
          arguments: {},
        });
        assert.equal(listEmptyRes.result.isError, false);
        assert.deepEqual(JSON.parse(listEmptyRes.result.content[0].text).instances, []);

        const docsRes = await sendRequest(22, 'tools/call', {
          name: 'query_docs',
          arguments: { query: 'adapter-steps', includeBlueprintSteps: true },
        });
        assert.equal(docsRes.result.isError, false);
        const docsPayload = JSON.parse(docsRes.result.content[0].text);
        assert.ok(Array.isArray(docsPayload.blueprintSteps) && docsPayload.blueprintSteps.length > 0);

        const startRes = await sendRequest(3, 'tools/call', {
          name: 'start_playground',
          arguments: { cms: 'joomla', site: tmp.dir, php: '8.4' },
        });
        assert.equal(startRes.result.isError, false, startRes.result.content[0].text);
        const started = JSON.parse(startRes.result.content[0].text);
        startedUrl = started.url;
        assert.equal(started.id, 'pg_1');
        assert.match(started.url, /^http:\/\/127\.0\.0\.1:\d+$/);

        const fetchRes = await sendRequest(4, 'tools/call', {
          name: 'fetch_page',
          arguments: { id: 'pg_1', path: '/' },
        });
        assert.equal(fetchRes.result.isError, false);
        const fetched = JSON.parse(fetchRes.result.content[0].text);
        assert.equal(fetched.status, 200);
        assert.equal(JSON.parse(fetched.body).cms, 'joomla-fixture');

        const logsRes = await sendRequest(5, 'tools/call', {
          name: 'read_php_logs',
          arguments: { id: 'pg_1', tail: 20 },
        });
        const logs = JSON.parse(logsRes.result.content[0].text);
        assert.ok(logs.lines.length >= 1);

        const cliRes = await sendRequest(6, 'tools/call', {
          name: 'run_cms_cli',
          arguments: { id: 'pg_1', args: ['user:list'] },
        });
        assert.equal(cliRes.result.isError, false, cliRes.result.content[0].text);
        const cliPayload = JSON.parse(cliRes.result.content[0].text);
        assert.equal(cliPayload.exitCode, 0);
        const parsedStdout = JSON.parse(cliPayload.stdout);
        assert.equal(parsedStdout.entrypoint, 'cli/joomla.php');
        assert.deepEqual(parsedStdout.args, ['user:list']);

        const badPhpRes = await sendRequest(7, 'tools/call', {
          name: 'start_playground',
          arguments: { cms: 'joomla', site: tmp.dir, php: '7.4' },
        });
        assert.equal(badPhpRes.result.isError, true);
        const badPhpPayload = JSON.parse(badPhpRes.result.content[0].text);
        assert.equal(badPhpPayload.code, 'invalid_php_version');
        assert.equal(badPhpPayload.retryable, false);
        assert.equal(typeof badPhpPayload.recovery, 'string');
        assert.ok(badPhpPayload.recovery.includes('--php='));
        assert.ok(Array.isArray(badPhpPayload.suggestions) && badPhpPayload.suggestions.length > 0);
      } finally {
        // Close stdin without calling stop_playground to verify automatic cleanup.
        child.stdin.end();
      }

      const exit = await exitPromise;
      assert.equal(exit.code, 0, `Expected exit 0, got ${exit.code}. STDERR:\n${stderr}`);

      if (startedUrl) {
        await assert.rejects(() => fetch(startedUrl));
      }
    } finally {
      tmp.cleanup();
    }
  });
});

describe('CLI E2E: cross-process --site locking', () => {
  it('rejects concurrent --site locks with exit code 30', async () => {
    const tmp = createTempDir('e2e-site-lock-');
    try {
      const siteDir = join(tmp.dir, 'site');
      mkdirSync(siteDir, { recursive: true });
      createMockWordPressSite(siteDir);
      writeFileSync(join(tmp.dir, 'bp.json'), JSON.stringify({ steps: [] }));

      const port = await getFreePort();
      const server = await startCliServer(['--wp', `--site=${siteDir}`, `--port=${port}`]);
      try {
        const conflictRes = await runCliProcess([
          'run-blueprint',
          '--wp',
          `--site=${siteDir}`,
          `--blueprint=${join(tmp.dir, 'bp.json')}`,
          '--json',
        ]);
        assert.equal(conflictRes.exitCode, 30, conflictRes.stderr);
        const conflictPayload = JSON.parse(conflictRes.stderr.trim());
        assert.equal(conflictPayload.error.code, 'site_locked');
      } finally {
        await server.stop('SIGTERM');
      }
    } finally {
      tmp.cleanup();
    }
  });
});

describe('CLI E2E: fetch one-shot HTTP verification', () => {
  it('smoke-tests a route with --verify-status, --fail-on-php-error, --headers, --output, and --json', async () => {
    const tmp = createTempDir('e2e-fetch-');
    try {
      const siteDir = join(tmp.dir, 'site');
      mkdirSync(siteDir, { recursive: true });
      createMockJoomlaSite(siteDir);
      writeFileSync(
        join(siteDir, 'php-warning.php'),
        '<?php echo "Warning: simulated failure in /var/www/html/php-warning.php on line 1";',
        'utf8'
      );

      const outFile = join(tmp.dir, 'home.json');
      const okRes = await runCliProcess([
        'fetch',
        '/',
        '--joomla',
        `--site=${siteDir}`,
        '--headers',
        `--output=${outFile}`,
        '--verify-status=200',
        '--fail-on-php-error',
        '--json',
      ]);

      assert.equal(okRes.exitCode, 0, okRes.stderr);
      const payload = JSON.parse(okRes.stdout.trim());
      assert.equal(payload.data.status, 200);
      assert.equal(payload.data.path, '/');
      assert.equal(payload.data.output, outFile);
      assert.ok(payload.data.bytes > 0);
      assert.ok(payload.data.headers);
      assert.deepEqual(payload.data.phpErrors, []);
      assert.equal(JSON.parse(readFileSync(outFile, 'utf8')).cms, 'joomla-fixture');

      // Status mismatch must fail non-zero with fetch_status_mismatch.
      const mismatchRes = await runCliProcess([
        'fetch',
        '/administrator/missing',
        '--joomla',
        `--site=${siteDir}`,
        '--verify-status=200',
        '--json',
      ]);
      assert.notEqual(mismatchRes.exitCode, 0);
      assert.equal(JSON.parse(mismatchRes.stderr.trim()).error.code, 'fetch_status_mismatch');

      // PHP error in body must fail non-zero when --fail-on-php-error is set.
      const phpErrRes = await runCliProcess([
        'fetch',
        '/php-warning.php',
        '--joomla',
        `--site=${siteDir}`,
        '--verify-status=200',
        '--fail-on-php-error',
        '--json',
      ]);
      assert.notEqual(phpErrRes.exitCode, 0);
      assert.equal(JSON.parse(phpErrRes.stderr.trim()).error.code, 'php_error_detected');

      // --status prints only HTTP status line, and --body prints response body to stdout.
      const statusOnlyRes = await runCliProcess([
        'fetch',
        '/php-warning.php',
        '--joomla',
        `--site=${siteDir}`,
        '--status',
      ]);
      assert.equal(statusOnlyRes.exitCode, 0, statusOnlyRes.stderr);
      assert.equal(statusOnlyRes.stdout.trim(), 'HTTP 200 OK');
      assert.equal(statusOnlyRes.stderr.includes('PHP errors detected'), false);

      const bodyRes = await runCliProcess([
        'fetch',
        '/',
        '--joomla',
        `--site=${siteDir}`,
        '--body',
      ]);
      assert.equal(bodyRes.exitCode, 0, bodyRes.stderr);
      assert.equal(JSON.parse(bodyRes.stdout.trim()).cms, 'joomla-fixture');
    } finally {
      tmp.cleanup();
    }
  });
});

describe('CLI E2E: publish-static --fail-on-error', () => {
  it('exits with code 1 when crawl errors occur under --fail-on-error and 0 without it', async () => {
    const tmp = createTempDir('e2e-publish-fail-');
    try {
      const siteDir = join(tmp.dir, 'site');
      const outDir = join(tmp.dir, 'dist');
      mkdirSync(siteDir, { recursive: true });
      createMockWordPressSite(siteDir);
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

      const failHumanRes = await runCliProcess([
        'publish-static',
        '--wp',
        `--site=${siteDir}`,
        `--output=${outDir}`,
        '--fail-on-error',
      ]);
      assert.equal(failHumanRes.exitCode, 1);
      assert.match(failHumanRes.stderr, /broken internal link/i);
      assert.match(failHumanRes.stderr, /\/broken-page/);

      const failJsonRes = await runCliProcess([
        'publish-static',
        '--wp',
        `--site=${siteDir}`,
        `--output=${outDir}`,
        '--fail-on-error',
        '--json',
      ]);
      assert.equal(failJsonRes.exitCode, 1);
      const failPayload = JSON.parse(failJsonRes.stdout.trim());
      assert.equal(failPayload.data.errors.length, 1);
      assert.equal(failPayload.data.errors[0].path, '/broken-page');
      assert.equal(failPayload.data.errors[0].status, 404);

      const okRes = await runCliProcess([
        'publish-static',
        '--wp',
        `--site=${siteDir}`,
        `--output=${outDir}`,
        '--json',
      ]);
      assert.equal(okRes.exitCode, 0, okRes.stderr);
    } finally {
      tmp.cleanup();
    }
  });
});

describe('CLI E2E: offline docs catalog', () => {
  it('includes all built-in adapters in `cms-playground docs adapter-steps --json`', async () => {
    const res = await runCliProcess(['docs', 'adapter-steps', '--json']);
    assert.equal(res.exitCode, 0, res.stderr);
    const payload = JSON.parse(res.stdout.trim());
    assert.equal(payload.data.mode, 'exact');
    assert.equal(payload.data.topic.slug, 'adapter-steps');
    for (const heading of [
      'Joomla (--joomla)',
      'WordPress (--wp)',
      'Drupal (--drupal)',
      'TYPO3 (--typo3)',
      'Kirby (--kirby)',
      'Laravel (--laravel)',
    ]) {
      assert.ok(
        payload.data.topic.headings.includes(heading),
        `Expected docs adapter-steps headings to include "${heading}"`
      );
    }
  });
});

describe('CLI E2E: read-only previews and status checks', () => {
  function fixture(t) {
    const { dir, cleanup } = createTempDir('cms-preview-');
    t.after(cleanup);
    const cache = join(dir, 'cache');
    const run = (...args) => runCliProcess([...args, '--json'], {
      cwd: dir,
      env: { CMS_PLAYGROUND_CACHE_DIR: cache },
    });
    return { dir, cache, run };
  }

  function validationError(result, code = 'invalid_option') {
    assert.equal(result.exitCode, 2, result.stderr || result.stdout);
    assert.equal(result.stdout, '');
    const { error } = JSON.parse(result.stderr);
    assert.equal(error.code, code);
    return error;
  }

  it('keeps cached bundles when cache clear receives --dry-run', async (t) => {
    const { cache, run } = fixture(t);
    mkdirSync(join(cache, 'wp'), { recursive: true });
    const archive = join(cache, 'wp', 'site.zip');
    writeFileSync(archive, 'cached');
    const result = await run('cache', 'clear', '--wp', '--dry-run');
    assert.equal(readFileSync(archive, 'utf8'), 'cached');
    assert.match(validationError(result).suggestions.join(' '), /cache ls/);
  });

  it('rejects fetch --dry-run before --reset can clear a site', async (t) => {
    const { dir, cache, run } = fixture(t);
    const site = join(dir, 'site');
    mkdirSync(site);
    writeFileSync(join(site, '.cms-playground-site.json'), '{"cms":"kirby"}');
    writeFileSync(join(site, 'content.txt'), 'saved');
    // Keep even the failing path offline if a regression reaches bundle installation.
    mkdirSync(join(cache, 'kirby'), { recursive: true });
    writeFileSync(join(cache, 'kirby', 'kirby-starterkit-latest.zip'), 'unused');
    const result = await run('fetch', '/', '--kirby', '--site=site', '--reset', '--dry-run', '--status');
    assert.equal(readFileSync(join(site, 'content.txt'), 'utf8'), 'saved');
    assert.match(validationError(result).message, /--dry-run/);
  });

  it('preserves local output and its manifest on publish-static --clean --dry-run', async (t) => {
    const { dir, run } = fixture(t);
    createMockWordPressSite(join(dir, 'site'));
    writeFileSync(join(dir, 'site', 'index.php'), '<html><body>New export</body></html>');
    const out = join(dir, 'dist');
    mkdirSync(out);
    writeFileSync(join(out, 'prior.html'), 'saved');
    const manifest = JSON.stringify({ schemaVersion: 1, files: { 'prior.html': {} } });
    const manifestPath = join(out, '.cms-playground-manifest.json');
    writeFileSync(manifestPath, manifest);
    const result = await run('publish-static', '--wp', '--site=site', '--clean', '--dry-run');
    assert.equal(readFileSync(join(out, 'prior.html'), 'utf8'), 'saved');
    assert.equal(readFileSync(manifestPath, 'utf8'), manifest);
    assert.equal(existsSync(join(out, 'index.html')), false);
    assert.match(validationError(result).message, /--dry-run/);
  });

  it('prevents a remote publish preview from resetting the local site', async (t) => {
    const { dir, run } = fixture(t);
    createMockWordPressSite(join(dir, 'site'));
    // An invalid version also prevents a download or upload if the guard regresses.
    const result = await run('publish-static', '--kirby=invalid', '--target=spacefast', '--site=site', '--reset', '--dry-run');
    assert.ok(existsSync(join(dir, 'site', 'wp-config.php')));
    assert.match(validationError(result).suggestions.join(' '), /--reset/);
  });

  it('rejects sync --status instead of pushing pending changes', async (t) => {
    const { dir, run } = fixture(t);
    const remote = join(dir, 'remote');
    createMockWordPressSite(join(dir, 'site'));
    const args = ['sync', '--wp', '--site=site', `--remote-mount=${pathToFileURL(remote).href}`];
    const status = await run(...args, '--direction=status');
    assert.equal(status.exitCode, 0, status.stderr);
    assert.ok(JSON.parse(status.stdout).data.diff.added.includes('wp-config.php'));
    assert.equal(existsSync(remote), false);
    const result = await run(...args, '--status');
    assert.equal(existsSync(remote), false);
    assert.match(validationError(result).suggestions.join(' '), /--direction=status/);
  });

  it('requires a site for start --reset even in a dry run', async (t) => {
    const { run } = fixture(t);
    validationError(await run('start', '--wp', '--reset', '--dry-run'), 'missing_option');
  });

  it('validates Blueprint versions during start previews and honors explicit overrides', async (t) => {
    const { dir, run } = fixture(t);
    writeFileSync(join(dir, 'bp.json'), JSON.stringify({
      preferredVersions: { kirby: '5.6.4', php: '7.4' }, steps: [],
    }));
    const args = ['start', '--kirby', '--blueprint=bp.json', '--dry-run'];
    validationError(await run(...args), 'invalid_php_version');
    const result = await run(...args, '--php=8.4');
    assert.equal(result.exitCode, 0, result.stderr);
    const { data } = JSON.parse(result.stdout);
    assert.equal(data.phpVersion, '8.4');
    assert.equal(data.version, '5.6.4');
  });

  it('returns a structured error when mcp is the docs query', async (t) => {
    const { run } = fixture(t);
    validationError(await run('docs', 'mcp', '--oops'));
  });
});

describe('CLI E2E: doctor and --dry-run', () => {
  it('runs doctor preflight checks and supports start --auto-mount --dry-run offline', async () => {
    const tmp = createTempDir('e2e-doctor-');
    try {
      writeFileSync(
        join(tmp.dir, 'plugin.php'),
        '<?php\n/**\n * Plugin Name: Doctor E2E Plugin\n */\n'
      );

      const doctorRes = await runCliProcess(['doctor', `--cwd=${tmp.dir}`, '--port=0', '--json']);
      assert.equal(doctorRes.exitCode, 0, doctorRes.stderr);
      const report = JSON.parse(doctorRes.stdout.trim()).data;
      assert.equal(report.ok, true);
      assert.equal(report.checks.length, 5);
      assert.equal(report.checks.find((c) => c.name === 'auto-mount').details.cms, 'wp');

      const dryStart = await runCliProcess(['start', '--wp', '--auto-mount', `--cwd=${tmp.dir}`, '--dry-run', '--json']);
      assert.equal(dryStart.exitCode, 0, dryStart.stderr);
      const dryPayload = JSON.parse(dryStart.stdout.trim()).data;
      assert.equal(dryPayload.dryRun, true);
      assert.equal(dryPayload.autoMount.kind, 'wp-plugin');
    } finally {
      tmp.cleanup();
    }
  });
});
