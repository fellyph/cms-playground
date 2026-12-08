import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_CMS_STATE_PATHS,
  EXIT_CODES,
  MANIFEST_FILENAME,
  PlaygroundError,
  REMOTE_META_FILENAME,
  STATE_MANIFEST_FILENAME,
  buildManifest,
  buildStateManifest,
  checkpointSqliteDatabases,
  computeStateDiff,
  computeStateRevision,
  createRemoteSyncSession,
  formatRemoteLocation,
  getPublisher,
  getRemoteProvider,
  listRemoteProviders,
  parseRemoteMountSpec,
  registerRemoteProvider,
  resolveAdapterStatePaths,
  resolveRemoteProvider,
  scanStateDirectory,
  spacefastPublisher,
  unregisterRemoteProvider,
} from '../src/index.js';

function makeTmpDir(prefix = 'cms-pg-remote-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('@cms-playground/core remote mount spec', () => {
  it('parses spacefast://, sf://, https://<slug>.spacefast.app, and file:// URIs', () => {
    const sf1 = parseRemoteMountSpec('spacefast://my-blog/wp/state?team=acme&access=private#staging');
    assert.equal(sf1.provider, 'spacefast');
    assert.equal(sf1.target, 'my-blog');
    assert.equal(sf1.prefix, 'wp/state');
    assert.equal(sf1.branch, 'staging');
    assert.deepEqual(sf1.params, { team: 'acme', access: 'private' });

    const sfAlias = parseRemoteMountSpec('sf://my-blog');
    assert.equal(sfAlias.provider, 'spacefast');
    assert.equal(sfAlias.target, 'my-blog');
    assert.equal(sfAlias.prefix, '');
    assert.equal(sfAlias.branch, 'main');

    const httpsUrl = parseRemoteMountSpec('https://my-blog.spacefast.app/cms-state?team=acme#feat/v2');
    assert.equal(httpsUrl.provider, 'spacefast');
    assert.equal(httpsUrl.target, 'my-blog');
    assert.equal(httpsUrl.prefix, 'cms-state');
    assert.equal(httpsUrl.branch, 'feat/v2');
    assert.deepEqual(httpsUrl.params, { team: 'acme' });

    const fileLoc = parseRemoteMountSpec('file:///tmp/cms-remote#dev');
    assert.equal(fileLoc.provider, 'file');
    assert.equal(fileLoc.target, '/tmp/cms-remote');
    assert.equal(fileLoc.branch, 'dev');
  });

  it('formats canonical remote URIs and strips secret query params', () => {
    const loc = parseRemoteMountSpec(
      'sf://my-blog/state?team=acme&token=super-secret&claim_token=abc&access=private#main'
    );
    const formatted = formatRemoteLocation(loc);
    assert.equal(formatted, 'spacefast://my-blog/state?access=private&team=acme#main');
    assert.ok(!formatted.includes('super-secret'));
    assert.ok(!formatted.includes('claim_token'));
  });

  it('rejects invalid URIs, traversal paths, and unknown schemes with PlaygroundError', () => {
    const badInputs = [
      '',
      '   ',
      'not-a-uri',
      'spacefast://',
      'spacefast:///only-prefix',
      'spacefast://site/../escape',
      'spacefast://site#../bad-branch',
      'https://example.com/not-spacefast',
      's3://unknown-provider-bucket',
      'file://',
    ];

    for (const input of badInputs) {
      assert.throws(
        () => parseRemoteMountSpec(input),
        (err) => err instanceof PlaygroundError &&
          err.code === 'invalid_remote_mount' &&
          err.exitCode === EXIT_CODES.VALIDATION,
        `Expected invalid_remote_mount for "${input}"`
      );
    }
  });
});

describe('@cms-playground/core remote provider registry', () => {
  it('registers built-in providers and supports custom provider schemes', () => {
    assert.ok(getRemoteProvider('file'));
    assert.ok(getRemoteProvider('spacefast'));
    assert.ok(getRemoteProvider('sf'));
    assert.ok(listRemoteProviders().length >= 2);

    const custom = {
      name: 'r2',
      label: 'Cloudflare R2',
      schemes: ['r2', 'cf-r2'],
      async readManifest() {
        return null;
      },
      async pull() {
        return { status: 'empty', manifest: null, filesPulled: 0, filesSkipped: 0, bytes: 0 };
      },
      async push({ manifest }) {
        return { status: 'pushed', manifest, filesPushed: 0, filesDeleted: 0, bytes: 0 };
      },
    };

    registerRemoteProvider(custom);
    try {
      assert.equal(getRemoteProvider('cf-r2'), custom);
      const parsed = parseRemoteMountSpec('cf-r2://my-bucket/wp#prod');
      assert.equal(parsed.provider, 'r2');
      assert.equal(parsed.target, 'my-bucket');
      assert.equal(parsed.prefix, 'wp');
      assert.equal(parsed.branch, 'prod');

      const resolved = resolveRemoteProvider('r2://my-bucket#prod');
      assert.equal(resolved.provider, custom);
      assert.equal(resolved.location.branch, 'prod');
    } finally {
      assert.equal(unregisterRemoteProvider('r2'), true);
      assert.equal(getRemoteProvider('r2'), null);
      assert.equal(getRemoteProvider('cf-r2'), null);
    }
  });
});

describe('@cms-playground/core remote state scanning & manifests', () => {
  it('resolves adapter state paths with override, defaults, and whole-site fallback', () => {
    assert.deepEqual(resolveAdapterStatePaths({ name: 'wp' }), [...DEFAULT_CMS_STATE_PATHS.wp]);
    assert.deepEqual(resolveAdapterStatePaths({ name: 'joomla' }), [...DEFAULT_CMS_STATE_PATHS.joomla]);
    assert.deepEqual(resolveAdapterStatePaths({ name: 'wp', statePaths: ['custom/db'] }), ['custom/db']);
    assert.deepEqual(resolveAdapterStatePaths({ name: 'custom-cms' }), []);
    assert.deepEqual(resolveAdapterStatePaths(null), []);
  });

  it('scans tracked paths, skips transient files, builds deterministic revisions, and diffs manifests', () => {
    const dir = makeTmpDir('cms-pg-state-');
    try {
      mkdirSync(join(dir, 'wp-content/database'), { recursive: true });
      mkdirSync(join(dir, 'wp-content/uploads'), { recursive: true });
      mkdirSync(join(dir, 'wp-includes'), { recursive: true });

      writeFileSync(join(dir, 'wp-content/database/.ht.sqlite'), 'sqlite-bytes-v1');
      writeFileSync(join(dir, 'wp-content/database/.ht.sqlite-shm'), 'transient-shm');
      writeFileSync(join(dir, 'wp-content/database/.ht.sqlite-journal'), 'transient-journal');
      writeFileSync(join(dir, 'wp-content/uploads/logo.png'), 'png-data');
      writeFileSync(join(dir, 'wp-content/uploads/.DS_Store'), 'mac-junk');
      writeFileSync(join(dir, 'wp-config.php'), '<?php // config');
      writeFileSync(join(dir, 'wp-includes/core.php'), '<?php // untracked');
      writeFileSync(join(dir, '.cms-playground.lock'), 'lock');
      writeFileSync(join(dir, STATE_MANIFEST_FILENAME), '{}');
      writeFileSync(join(dir, REMOTE_META_FILENAME), '{}');

      const statePaths = resolveAdapterStatePaths({ name: 'wp' });
      const files = scanStateDirectory(dir, statePaths);
      assert.deepEqual(Object.keys(files), [
        'wp-config.php',
        'wp-content/database/.ht.sqlite',
        'wp-content/uploads/logo.png',
      ]);

      const manifest1 = buildStateManifest({ rootDir: dir, statePaths, cms: 'wp', branch: 'main' });
      const manifest1Again = buildStateManifest({ rootDir: dir, statePaths, cms: 'wp', branch: 'main' });
      assert.equal(manifest1.revision, manifest1Again.revision);
      assert.equal(manifest1.revision, computeStateRevision(files));
      assert.equal(manifest1.stats.totalFiles, 3);

      // Modify one file, add one, delete one.
      writeFileSync(join(dir, 'wp-content/database/.ht.sqlite'), 'sqlite-bytes-v2');
      writeFileSync(join(dir, 'wp-content/uploads/banner.jpg'), 'jpg-data');
      rmSync(join(dir, 'wp-content/uploads/logo.png'));

      const manifest2 = buildStateManifest({
        rootDir: dir,
        statePaths,
        cms: 'wp',
        branch: 'main',
        parentRevision: manifest1.revision,
      });
      const diff = computeStateDiff(manifest1, manifest2);
      assert.equal(diff.hasChanges, true);
      assert.deepEqual(diff.added, ['wp-content/uploads/banner.jpg']);
      assert.deepEqual(diff.modified, ['wp-content/database/.ht.sqlite']);
      assert.deepEqual(diff.deleted, ['wp-content/uploads/logo.png']);
      assert.deepEqual(diff.unchanged, ['wp-config.php']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects symlinks escaping the state root directory', () => {
    const rootDir = makeTmpDir('cms-pg-sym-root-');
    const outsideDir = makeTmpDir('cms-pg-sym-outside-');
    try {
      const secretFile = join(outsideDir, 'secret.txt');
      writeFileSync(secretFile, 'do-not-exfiltrate');
      mkdirSync(join(rootDir, 'data'), { recursive: true });
      symlinkSync(secretFile, join(rootDir, 'data/leak.txt'));

      assert.throws(
        () => scanStateDirectory(rootDir, ['data']),
        (err) => err instanceof PlaygroundError && err.code === 'unsafe_state_path'
      );
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('checkpointSqliteDatabases is a safe no-op without PHP and handles PHP errors gracefully', async () => {
    const noPhp = await checkpointSqliteDatabases(null, '/var/www/html', ['data']);
    assert.equal(noPhp.skipped, true);
    assert.deepEqual(noPhp.checkpointed, []);

    const throwingPhp = {
      async run() {
        throw new Error('pdo missing');
      },
    };
    const errRes = await checkpointSqliteDatabases(throwingPhp, '/var/www/html', ['data']);
    assert.equal(errRes.skipped, true);

    const okPhp = {
      async run() {
        return { text: JSON.stringify({ checkpointed: ['data/site.sqlite'], skipped: false }) };
      },
    };
    const okRes = await checkpointSqliteDatabases(okPhp, '/var/www/html', ['data']);
    assert.equal(okRes.skipped, false);
    assert.deepEqual(okRes.checkpointed, ['data/site.sqlite']);
  });
});

describe('@cms-playground/core file:// remote sync round-trip', () => {
  it('supports empty pull, push, fresh pull, conflict detection, --force override, and idempotent no-op push', async () => {
    const remoteDir = makeTmpDir('cms-pg-file-remote-');
    const siteA = makeTmpDir('cms-pg-site-a-');
    const siteB = makeTmpDir('cms-pg-site-b-');
    const adapter = { name: 'joomla' };
    const remoteUri = `file://${remoteDir}#main`;

    try {
      const sessionA = createRemoteSyncSession({ remoteMount: remoteUri, adapter, siteDir: siteA });

      // 1. Empty remote pull
      const emptyPull = await sessionA.pull();
      assert.equal(emptyPull.status, 'empty');
      assert.equal(emptyPull.manifest, null);
      assert.equal(sessionA.getStatus().status, 'idle');

      // 2. Local write + push
      mkdirSync(join(siteA, 'data'), { recursive: true });
      mkdirSync(join(siteA, 'images'), { recursive: true });
      writeFileSync(join(siteA, 'data/joomla.sqlite'), 'db-v1');
      writeFileSync(join(siteA, 'images/hero.png'), 'hero-v1');
      writeFileSync(join(siteA, 'configuration.php'), '<?php $db = "sqlite";');

      const push1 = await sessionA.push({ message: 'initial state' });
      assert.equal(push1.status, 'pushed');
      assert.equal(push1.filesPushed, 3);
      assert.equal(push1.filesDeleted, 0);
      assert.ok(existsSync(join(siteA, REMOTE_META_FILENAME)));

      // 3. Idempotent no-op push
      const noopPush = await sessionA.push();
      assert.equal(noopPush.status, 'unchanged');
      assert.equal(noopPush.filesPushed, 0);

      // 4. Fresh directory pull (site B)
      const sessionB = createRemoteSyncSession({ remoteMount: remoteUri, adapter, siteDir: siteB });
      const pullB = await sessionB.pull();
      assert.equal(pullB.status, 'pulled');
      assert.equal(pullB.filesPulled, 3);
      assert.equal(pullB.filesSkipped, 0);
      assert.equal(readFileSync(join(siteB, 'data/joomla.sqlite'), 'utf8'), 'db-v1');

      // Re-pulling unchanged files skips them via SHA-256
      const pullBAgain = await sessionB.pull();
      assert.equal(pullBAgain.filesPulled, 0);
      assert.equal(pullBAgain.filesSkipped, 3);

      // 5. Modify and delete in site B, then push
      writeFileSync(join(siteB, 'data/joomla.sqlite'), 'db-v2-from-B');
      rmSync(join(siteB, 'images/hero.png'));
      const pushB = await sessionB.push();
      assert.equal(pushB.status, 'pushed');
      assert.equal(pushB.filesPushed, 1);
      assert.equal(pushB.filesDeleted, 1);

      // 6. Site A (still on rev1) modifies locally and tries to push -> conflict!
      // Also verify cross-restart persistence by instantiating a brand new session on siteA.
      const sessionARestarted = createRemoteSyncSession({ remoteMount: remoteUri, adapter, siteDir: siteA });
      assert.equal(sessionARestarted.getStatus().lastRevision, push1.manifest.revision);

      writeFileSync(join(siteA, 'data/joomla.sqlite'), 'db-v2-from-A');
      await assert.rejects(
        () => sessionARestarted.push(),
        (err) => err instanceof PlaygroundError &&
          err.code === 'remote_conflict' &&
          err.exitCode === EXIT_CODES.CONFLICT
      );
      assert.equal(sessionARestarted.getStatus().status, 'conflict');

      // 7. Force override succeeds
      const forcedPush = await sessionARestarted.push({ force: true });
      assert.equal(forcedPush.status, 'pushed');
      assert.equal(sessionARestarted.getStatus().status, 'idle');

      // Verify remote now has site A's version
      const pullBAfterForce = await sessionB.pull();
      assert.equal(pullBAfterForce.status, 'pulled');
      assert.equal(readFileSync(join(siteB, 'data/joomla.sqlite'), 'utf8'), 'db-v2-from-A');
    } finally {
      rmSync(remoteDir, { recursive: true, force: true });
      rmSync(siteA, { recursive: true, force: true });
      rmSync(siteB, { recursive: true, force: true });
    }
  });
});

describe('@cms-playground/core spacefast:// provider with mocked sf CLI', () => {
  it('handles empty space (404), push staging & receipt parsing, and incremental pull', async () => {
    const siteDir = makeTmpDir('cms-pg-sf-site-');
    const calls = [];
    const remoteObjects = new Map();

    const mockExecFile = async (bin, args) => {
      calls.push({ bin, args: [...args] });

      if (args[0] === 'fetch') {
        const remotePath = args[1];
        const outIdx = args.indexOf('--output');
        const outFile = args[outIdx + 1];
        if (!remoteObjects.has(remotePath)) {
          const err = new Error('Not found');
          err.stderr = JSON.stringify({ error: { code: 'not_found', status: 404, message: 'File not found' } });
          throw err;
        }
        writeFileSync(outFile, remoteObjects.get(remotePath));
        return { stdout: JSON.stringify({ ok: true }), stderr: '' };
      }

      if (args[0] === 'publish') {
        const stageDir = args[1];
        // Capture all staged files into our mock Spacefast bucket
        const capture = (dir, relBase = '') => {
          const manifestPath = join(dir, relBase, STATE_MANIFEST_FILENAME);
          if (existsSync(manifestPath)) {
            const key = relBase ? `${relBase}/${STATE_MANIFEST_FILENAME}` : STATE_MANIFEST_FILENAME;
            remoteObjects.set(key, readFileSync(manifestPath));
            const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
            for (const relPath of Object.keys(manifest.files)) {
              const fullKey = relBase ? `${relBase}/${relPath}` : relPath;
              remoteObjects.set(fullKey, readFileSync(join(dir, fullKey)));
            }
          }
        };
        capture(stageDir, 'wp-state');

        return {
          stdout: JSON.stringify({
            data: {
              space: { id: 'spc_123', slug: 'my-cms' },
              version: { id: 'ver_456' },
              urls: {
                live: 'https://my-cms.spacefast.app',
                version: 'https://ver-456.my-cms.spacefast.app',
              },
            },
          }),
          stderr: '',
        };
      }

      throw new Error(`Unexpected sf command: ${args.join(' ')}`);
    };

    try {
      const session = createRemoteSyncSession({
        remoteMount: 'spacefast://my-cms/wp-state?team=acme&access=private#main',
        adapter: { name: 'wp' },
        siteDir,
        providerOptions: { execFile: mockExecFile, token: 'sf_tok_test' },
      });

      // 1. Empty space pull returns empty on 404
      const emptyPull = await session.pull();
      assert.equal(emptyPull.status, 'empty');
      assert.equal(calls[0].bin, 'sf');
      assert.deepEqual(calls[0].args.slice(0, 4), ['fetch', `wp-state/${STATE_MANIFEST_FILENAME}`, '--space', 'my-cms']);
      assert.ok(calls[0].args.includes('--team'));
      assert.ok(calls[0].args.includes('acme'));
      assert.ok(calls[0].args.includes('--token'));
      assert.ok(calls[0].args.includes('sf_tok_test'));

      // 2. Write local WP state and push
      mkdirSync(join(siteDir, 'wp-content/database'), { recursive: true });
      writeFileSync(join(siteDir, 'wp-content/database/.ht.sqlite'), 'wp-db-bytes');
      writeFileSync(join(siteDir, 'wp-config.php'), '<?php // wp');

      const pushRes = await session.push({ message: 'sync wp' });
      assert.equal(pushRes.status, 'pushed');
      assert.equal(pushRes.spaceId, 'spc_123');
      assert.equal(pushRes.versionId, 'ver_456');
      assert.equal(pushRes.url, 'https://my-cms.spacefast.app');
      assert.equal(pushRes.versionUrl, 'https://ver-456.my-cms.spacefast.app');

      const publishCall = calls.find((c) => c.args[0] === 'publish');
      assert.ok(publishCall);
      assert.ok(publishCall.args.includes('--space'));
      assert.ok(publishCall.args.includes('my-cms'));
      assert.ok(publishCall.args.includes('--mode'));
      assert.ok(publishCall.args.includes('files'));
      assert.ok(publishCall.args.includes('--access'));
      assert.ok(publishCall.args.includes('private'));
      assert.ok(publishCall.args.includes('--git-branch'));
      assert.ok(publishCall.args.includes('main'));
      assert.ok(publishCall.args.includes('--publish-mode'));
      assert.ok(publishCall.args.includes('snapshot'));
      assert.ok(publishCall.args.includes('--json'));
      assert.ok(publishCall.args.includes('-y'));
      assert.ok(publishCall.args.includes('--message'));
      assert.ok(publishCall.args.includes('sync wp'));

      // Verify temp stage dir was cleaned up
      assert.equal(existsSync(publishCall.args[1]), false);

      // 3. Incremental pull skips unchanged files and downloads only missing ones
      rmSync(join(siteDir, 'wp-config.php'));
      const beforeFetchCount = calls.length;
      const pullRes = await session.pull();
      assert.equal(pullRes.status, 'pulled');
      assert.equal(pullRes.filesPulled, 1);
      assert.equal(pullRes.filesSkipped, 1);
      assert.equal(readFileSync(join(siteDir, 'wp-config.php'), 'utf8'), '<?php // wp');
      // Only 2 fetch calls: manifest + wp-config.php (skipped .ht.sqlite)
      assert.equal(calls.length - beforeFetchCount, 2);
    } finally {
      rmSync(siteDir, { recursive: true, force: true });
    }
  });

  it('classifies missing sf CLI (ENOENT) and auth errors into structured PlaygroundError', async () => {
    const siteDir = makeTmpDir('cms-pg-sf-err-');
    try {
      const enoentSession = createRemoteSyncSession({
        remoteMount: 'spacefast://my-cms#main',
        siteDir,
        providerOptions: {
          execFile: async () => {
            const err = new Error('spawn sf ENOENT');
            err.code = 'ENOENT';
            throw err;
          },
        },
      });

      await assert.rejects(
        () => enoentSession.pull(),
        (err) => err instanceof PlaygroundError &&
          err.code === 'dependency_missing' &&
          err.exitCode === EXIT_CODES.NOT_FOUND
      );

      const authSession = createRemoteSyncSession({
        remoteMount: 'spacefast://my-cms#main',
        siteDir,
        providerOptions: {
          execFile: async () => {
            const err = new Error('Unauthorized');
            err.stderr = JSON.stringify({ error: { code: 'auth_required', message: 'No API key configured' } });
            throw err;
          },
        },
      });

      await assert.rejects(
        () => authSession.pull(),
        (err) => err instanceof PlaygroundError &&
          err.code === 'auth_required' &&
          err.exitCode === EXIT_CODES.VALIDATION
      );
    } finally {
      rmSync(siteDir, { recursive: true, force: true });
    }
  });
});

describe('@cms-playground/core spacefast static publisher', () => {
  it('is registered in the publisher registry and invokes sf publish --mode website', async () => {
    assert.equal(getPublisher('spacefast'), spacefastPublisher);

    const encoder = new TextEncoder();
    const files = new Map([
      ['index.html', { body: encoder.encode('<h1>Hello</h1>'), contentType: 'text/html', sourcePath: '/', isHtml: true }],
      ['style.css', { body: encoder.encode('body{color:black}'), contentType: 'text/css', sourcePath: '/style.css', isHtml: false }],
    ]);
    const manifest = buildManifest({ files, cms: { name: 'wp', version: '6.8', phpVersion: '8.4' } });

    let capturedBin = null;
    let capturedArgs = null;
    let stagedFilesAtCall = {};

    const mockExecFile = async (bin, args) => {
      capturedBin = bin;
      capturedArgs = [...args];
      const stageDir = args[1];
      stagedFilesAtCall = {
        index: existsSync(join(stageDir, 'index.html')),
        css: existsSync(join(stageDir, 'style.css')),
        manifest: existsSync(join(stageDir, MANIFEST_FILENAME)),
      };
      return {
        stdout: JSON.stringify({
          space: { id: 'spc_web_1', slug: 'my-static-site' },
          version: { id: 'ver_web_9' },
          urls: {
            live: 'https://my-static-site.spacefast.app',
            version: 'https://ver-web-9.my-static-site.spacefast.app',
          },
        }),
        stderr: '',
      };
    };

    const result = await spacefastPublisher.publish({
      files,
      manifest,
      options: {
        space: 'my-static-site',
        team: 'acme',
        access: 'public',
        gitBranch: 'main',
        message: 'deploy static',
        dryRun: true,
        execFile: mockExecFile,
      },
    });

    assert.equal(capturedBin, 'sf');
    assert.equal(capturedArgs[0], 'publish');
    assert.ok(capturedArgs.includes('--mode'));
    assert.ok(capturedArgs.includes('website'));
    assert.ok(capturedArgs.includes('--json'));
    assert.ok(capturedArgs.includes('-y'));
    assert.ok(capturedArgs.includes('--space'));
    assert.ok(capturedArgs.includes('my-static-site'));
    assert.ok(capturedArgs.includes('--team'));
    assert.ok(capturedArgs.includes('acme'));
    assert.ok(capturedArgs.includes('--access'));
    assert.ok(capturedArgs.includes('public'));
    assert.ok(capturedArgs.includes('--git-branch'));
    assert.ok(capturedArgs.includes('main'));
    assert.ok(capturedArgs.includes('--message'));
    assert.ok(capturedArgs.includes('deploy static'));
    assert.ok(capturedArgs.includes('--dry-run'));

    assert.deepEqual(stagedFilesAtCall, { index: true, css: true, manifest: true });
    // Temp staging directory should be cleaned up when keepOutput is not set
    assert.equal(existsSync(capturedArgs[1]), false);

    assert.equal(result.target, 'spacefast');
    assert.equal(result.spaceId, 'spc_web_1');
    assert.equal(result.spaceSlug, 'my-static-site');
    assert.equal(result.versionId, 'ver_web_9');
    assert.equal(result.url, 'https://my-static-site.spacefast.app');
    assert.equal(result.versionUrl, 'https://ver-web-9.my-static-site.spacefast.app');
    assert.equal(result.dryRun, true);
    assert.equal(result.filesWritten, 2);
  });
});
