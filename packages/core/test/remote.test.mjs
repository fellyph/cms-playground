import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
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

    const target = join(tmpdir(), 'cms-remote');
    const fileLoc = parseRemoteMountSpec(`${pathToFileURL(target).href}#dev`);
    assert.equal(fileLoc.provider, 'file');
    assert.equal(fileLoc.target, target);
    assert.equal(fileLoc.branch, 'dev');
  });

  it('parses the built-in schemes and overrides a file branch when no provider is registered', () => {
    const root = makeTmpDir();
    const spacefast = getRemoteProvider('spacefast');
    unregisterRemoteProvider('spacefast');
    try {
      for (const providers of [undefined, null, []]) {
        for (const uri of ['spacefast://my-blog/state?team=acme#dev', 'sf://my-blog/state?team=acme#dev',
          'https://my-blog.spacefast.app/state?team=acme#dev']) {
          const { raw, ...location } = parseRemoteMountSpec(uri, { providers });
          assert.equal(raw, uri);
          assert.deepEqual(location, {
            provider: 'spacefast', target: 'my-blog', prefix: 'state', branch: 'dev', params: { team: 'acme' },
          });
        }
      }

      const open = (branch) =>
        createRemoteSyncSession({ siteDir: root, remoteMount: `${pathToFileURL(root).href}#main`, branch });
      assert.equal(open('dev').location.branch, 'dev');
      assert.equal(open('feat%2Fv2').location.branch, 'feat/v2');
      assert.throws(() => open('../evil'), { code: 'invalid_remote_mount', message: 'Invalid remote branch name.' });
    } finally {
      registerRemoteProvider(spacefast);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('formats only the public target, prefix and branch', () => {
    const loc = parseRemoteMountSpec(
      'sf://my-blog/state?team=acme&token=super-secret&claim_token=abc&access=private#main'
    );
    const formatted = formatRemoteLocation(loc);
    assert.equal(formatted, 'spacefast://my-blog/state#main');
  });

  it('keeps provider options private in status, metadata, logs and errors', async (t) => {
    const root = makeTmpDir();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const query = 'token=marker-a&claimToken=marker-b&claim-token=marker-c&custom=marker-d';
    const log = [];
    const store = pathToFileURL(join(root, 'store')).href;
    const siteDir = join(root, 'site');
    const session = createRemoteSyncSession({
      siteDir,
      remoteMount: `${store}?prefix=blog&${query}#dev`,
      log: (msg) => log.push(msg),
    });
    await session.push();
    assert.equal(session.getStatus().location.formatted, `file://${join(root, 'store')}?prefix=blog#dev`);
    assert.doesNotMatch(JSON.stringify([session, session.getStatus(), log,
      readFileSync(join(siteDir, REMOTE_META_FILENAME), 'utf8')]), /marker-/);

    for (const uri of ['sf://', 'file:///', 'https://example.org/', 'bad-uri']) {
      assert.throws(() => parseRemoteMountSpec(`${uri}?${query}`),
        (error) => error.code === 'invalid_remote_mount' && !error.message.includes('marker-'));
    }
    for (const claim of ['claimToken', 'claim-token']) {
      let args;
      const failing = createRemoteSyncSession({
        siteDir,
        remoteMount: `sf://example/site?${claim}=marker-claim#dev`,
        providerOptions: {
          token: 'marker-token',
          execFile: async (_, argv) => {
            args = argv;
            throw new Error(`Command failed: sf ${argv.join(' ')}`);
          },
        },
      });
      await assert.rejects(failing.pull(), (error) => {
        assert.doesNotMatch(error.message, /marker-/);
        assert.equal(error.code, 'spacefast_error');
        return true;
      });
      assert.ok(args.includes('marker-claim') && args.includes('marker-token'));
      assert.doesNotMatch(JSON.stringify(failing.getStatus()), /marker-/);
    }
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
  it('syncs Laravel application state without environment secrets, dependencies or runtime caches', (t) => {
    const root = makeTmpDir();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const tracked = [
      'app/Models/User.php', 'bootstrap/app.php', 'bootstrap/providers.php', 'config/app.php',
      'database/database.sqlite', 'database/database.sqlite-wal', 'database/migrations/users.php',
      'database/seeders/DatabaseSeeder.php', 'database/factories/UserFactory.php', 'lang/pt_BR/messages.php',
      'public/index.php', 'resources/views/home.blade.php',
      'routes/web.php', 'storage/app/public/image.jpg',
    ];
    const ignored = [
      '.env', 'bootstrap/cache/config.php', 'database/database.sqlite-shm', 'storage/framework/views/page.php',
      'storage/logs/laravel.log', 'vendor/autoload.php',
    ];
    for (const file of [...tracked, ...ignored]) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), 'test');
    }
    const files = scanStateDirectory(root, resolveAdapterStatePaths('laravel'));
    assert.deepEqual(Object.keys(files), tracked.sort());
  });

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
  it('only checkpoints SQLite and records a revision on a real push', async (t) => {
    const root = makeTmpDir();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const siteDir = join(root, 'site');
    mkdirSync(siteDir);
    writeFileSync(join(siteDir, 'site.sqlite'), 'data');
    const php = { run: t.mock.fn(async () => ({ text: '{}' })) };
    const session = createRemoteSyncSession({
      siteDir, php, remoteMount: pathToFileURL(join(root, 'store')).href,
    });

    const initial = session.getStatus();
    const preview = await session.push({ dryRun: true });
    assert.equal(preview.filesPushed, 1);
    assert.equal(php.run.mock.callCount(), 0);
    assert.deepEqual(session.getStatus(), initial);

    const pushed = await session.push();
    assert.equal(php.run.mock.callCount(), 1);
    assert.equal(session.getStatus().lastRevision, pushed.manifest.revision);
    const unchanged = await session.push({ dryRun: true });
    assert.equal(unchanged.dryRun, true);
    assert.equal(unchanged.filesPushed, 0);
    assert.equal(php.run.mock.callCount(), 1);
  });

  it('merges independent changes and detects edit/delete conflicts before touching the site', async (t) => {
    const root = makeTmpDir();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const remoteMount = pathToFileURL(join(root, 'store')).href;
    const session = (name) => createRemoteSyncSession({
      siteDir: join(root, name), remoteMount, adapter: { name: 'kirby' },
    });
    const path = (name, file) => join(root, name, 'content', file);
    const a = session('a');
    const b = session('b');
    mkdirSync(join(root, 'a', 'content'), { recursive: true });
    for (const file of ['site', 'draft', 'note', 'page']) writeFileSync(path('a', file), 'original');
    await a.push();
    await b.pull();
    writeFileSync(path('b', 'site'), 'local title');
    writeFileSync(path('b', 'new'), 'unpublished');
    rmSync(path('b', 'note'));
    rmSync(path('a', 'draft'));
    writeFileSync(path('a', 'page'), 'remote page');
    await a.push();

    const preview = await b.pull({ dryRun: true });
    assert.deepEqual(preview.diff.deleted, ['content/draft']);
    assert.deepEqual(preview.diff.modified, ['content/page']);
    assert.deepEqual(preview.diff.added, []);
    assert.equal((await b.pull()).filesDeleted, 1);
    assert.equal(readFileSync(path('b', 'site'), 'utf8'), 'local title');
    assert.equal(readFileSync(path('b', 'page'), 'utf8'), 'remote page');
    assert.equal(readFileSync(path('b', 'new'), 'utf8'), 'unpublished');
    assert.equal(existsSync(path('b', 'draft')), false);
    assert.equal(existsSync(path('b', 'note')), false);
    await b.push();
    await session('c').pull();
    assert.equal(existsSync(path('c', 'draft')), false);
    assert.equal(readFileSync(path('c', 'site'), 'utf8'), 'local title');

    await a.pull();
    writeFileSync(path('a', 'aaa'), 'remote addition');
    writeFileSync(path('a', 'site'), 'remote title');
    rmSync(path('a', 'page'));
    await a.push();
    writeFileSync(path('b', 'page'), 'unpublished edit');
    writeFileSync(path('b', 'site'), 'another edit');
    const revision = b.getStatus().lastRevision;
    await assert.rejects(b.pull(), { code: 'remote_conflict', exitCode: EXIT_CODES.CONFLICT });
    assert.equal(b.getStatus().status, 'conflict');
    assert.equal(b.getStatus().lastRevision, revision);
    assert.equal(existsSync(path('b', 'aaa')), false);
    assert.equal(readFileSync(path('b', 'site'), 'utf8'), 'another edit');
    assert.equal(readFileSync(path('b', 'page'), 'utf8'), 'unpublished edit');
    await b.pull({ force: true });
    assert.equal(readFileSync(path('b', 'site'), 'utf8'), 'remote title');
  });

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
  it('only fetches the manifest during previews and cleans up the CLI output file', async (t) => {
    const root = makeTmpDir();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const outputs = [];
    const session = createRemoteSyncSession({
      siteDir: join(root, 'preview'),
      remoteMount: 'sf://my-cms#main',
      providerOptions: {
        async execFile(bin, args) {
          assert.equal(bin, 'sf');
          assert.deepEqual(args.slice(0, 2), ['fetch', STATE_MANIFEST_FILENAME]);
          const output = args[args.indexOf('--output') + 1];
          outputs.push(output);
          writeFileSync(output, JSON.stringify({ files: { 'page.txt': { sha256: 'abc', size: 3 } } }));
          return { stdout: '{}' };
        },
      },
    });

    assert.equal((await session.pull({ dryRun: true })).filesPulled, 1);
    assert.equal((await session.push({ dryRun: true, force: true })).filesDeleted, 1);
    assert.equal(outputs.length, 2);
    for (const output of outputs) {
      assert.equal(dirname(output), resolve(tmpdir()));
      assert.equal(existsSync(output), false);
    }
    assert.equal(existsSync(join(root, 'preview')), false);
  });

  function mockSpacefast() {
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
        // sf fetch addresses the live space by path. Git metadata has no effect on reads.
        if (args[args.indexOf('--publish-mode') + 1] !== 'additive') remoteObjects.clear();
        for (const entry of readdirSync(stageDir, { recursive: true, withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const file = join(entry.parentPath, entry.name);
          remoteObjects.set(relative(stageDir, file).split(sep).join('/'), readFileSync(file));
        }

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
    return { calls, remoteObjects, mockExecFile };
  }

  it('isolates Spacefast reads, updates and conflicts by branch in one space and prefix', async (t) => {
    const root = makeTmpDir();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { mockExecFile } = mockSpacefast();
    const session = (dir, branch) => createRemoteSyncSession({
      remoteMount: `sf://my-cms/wp-state#${branch}`,
      siteDir: join(root, dir),
      providerOptions: { execFile: mockExecFile },
    });
    const check = async (dir, branch, revision, content) => {
      const reader = session(dir, branch);
      const { manifest } = await reader.pull();
      assert.equal(manifest.branch, branch);
      assert.equal(manifest.revision, revision);
      assert.equal(readFileSync(join(root, dir, 'page.txt'), 'utf8'), content);
      return reader;
    };

    const main = session('main', 'main');
    const feature = session('feature', 'feature/v2');
    mkdirSync(join(root, 'main'));
    mkdirSync(join(root, 'feature'));
    writeFileSync(join(root, 'main/page.txt'), 'live');
    writeFileSync(join(root, 'feature/page.txt'), 'draft');
    const live = await main.push();
    const draft = await feature.push();
    assert.notEqual(live.manifest.revision, draft.manifest.revision);
    await check('live-copy', 'main', live.manifest.revision, 'live');
    const stale = await check('draft-copy', 'feature/v2', draft.manifest.revision, 'draft');

    writeFileSync(join(root, 'feature/page.txt'), 'reviewed');
    const updated = await feature.push();
    assert.equal(updated.manifest.parentRevision, draft.manifest.revision);
    await check('still-live', 'main', live.manifest.revision, 'live');
    await check('new-draft', 'feature/v2', updated.manifest.revision, 'reviewed');
    writeFileSync(join(root, 'draft-copy/page.txt'), 'old draft');
    await assert.rejects(stale.push(), { code: 'remote_conflict' });
    assert.equal((await main.push()).status, 'unchanged');
    writeFileSync(join(root, 'main/page.txt'), 'published');
    await main.push();
    await check('after-main-push', 'feature/v2', updated.manifest.revision, 'reviewed');

    const missing = await session('missing', 'feature').pull();
    assert.equal(missing.status, 'empty');
    assert.equal(existsSync(join(root, 'missing/page.txt')), false);
  });

  it('refuses legacy Spacefast state from another branch even with force', async (t) => {
    const siteDir = makeTmpDir();
    t.after(() => rmSync(siteDir, { recursive: true, force: true }));
    const { mockExecFile, remoteObjects, calls } = mockSpacefast();
    remoteObjects.set(STATE_MANIFEST_FILENAME, JSON.stringify({ branch: 'old', files: {} }));
    const session = createRemoteSyncSession({
      siteDir,
      remoteMount: 'sf://my-cms',
      providerOptions: { execFile: mockExecFile },
    });
    await assert.rejects(session.pull(), { code: 'invalid_remote_manifest' });
    await assert.rejects(session.push({ force: true }), { code: 'invalid_remote_manifest' });
    assert.ok(calls.every(({ args }) => args[0] === 'fetch'));
  });

  it('reserves the Spacefast branch directory against main prefixes and uploads', async (t) => {
    const siteDir = makeTmpDir();
    t.after(() => rmSync(siteDir, { recursive: true, force: true }));
    const { mockExecFile, calls } = mockSpacefast();
    const options = { siteDir, providerOptions: { execFile: mockExecFile } };
    const reserved = '_cms-playground-branches';
    const nested = createRemoteSyncSession({ ...options, remoteMount: `sf://my-cms/${reserved}/test` });
    await assert.rejects(nested.pull(), { code: 'invalid_remote_mount' });
    const root = createRemoteSyncSession({ ...options, remoteMount: 'sf://my-cms' });
    mkdirSync(join(siteDir, reserved));
    writeFileSync(join(siteDir, reserved, 'page.txt'), 'overwrite');
    await assert.rejects(root.push(), { code: 'invalid_remote_mount' });
    assert.ok(calls.every(({ args }) => args[0] === 'fetch'));
  });

  it('handles empty space (404), push staging & receipt parsing, and incremental pull', async () => {
    const siteDir = makeTmpDir('cms-pg-sf-site-');
    const { mockExecFile, calls } = mockSpacefast();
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
      assert.ok(publishCall.args.includes('additive'));
      assert.ok(publishCall.args.includes('--json'));
      assert.ok(publishCall.args.includes('-y'));
      assert.ok(publishCall.args.includes('--message'));
      assert.ok(publishCall.args.includes('sync wp'));

      // Verify temp stage dir was cleaned up
      assert.equal(existsSync(publishCall.args[1]), false);

      // Only a remote change should be downloaded. Keep the unpushed database edit.
      const writerDir = join(siteDir, 'writer');
      const writer = createRemoteSyncSession({
        remoteMount: 'spacefast://my-cms/wp-state#main',
        adapter: { name: 'wp' },
        siteDir: writerDir,
        providerOptions: { execFile: mockExecFile },
      });
      await writer.pull();
      writeFileSync(join(writerDir, 'wp-config.php'), '<?php // updated');
      await writer.push();
      writeFileSync(join(siteDir, 'wp-content/database/.ht.sqlite'), 'local change');
      const beforeFetchCount = calls.length;
      const pullRes = await session.pull();
      assert.equal(pullRes.status, 'pulled');
      assert.equal(pullRes.filesPulled, 1);
      assert.equal(pullRes.filesSkipped, 1);
      assert.equal(readFileSync(join(siteDir, 'wp-config.php'), 'utf8'), '<?php // updated');
      assert.equal(readFileSync(join(siteDir, 'wp-content/database/.ht.sqlite'), 'utf8'), 'local change');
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

  it('keeps the export in outputDir with keepOutput, and accepts branch as an alias of gitBranch', async () => {
    const root = makeTmpDir();
    const outputDir = join(root, 'export');
    const publish = async (options) => {
      let args;
      const result = await spacefastPublisher.publish({
        files: new Map([['index.html', { body: Buffer.from('ok') }]]),
        options: {
          dryRun: true,
          execFile: async (_bin, argv) => {
            args = argv;
            return { stdout: '{}', stderr: '' };
          },
          ...options,
        },
      });
      return { result, stageDir: args[1], branch: args[args.indexOf('--git-branch') + 1] };
    };
    try {
      const kept = await publish({ gitBranch: 'staging', branch: 'main', outputDir, keepOutput: true });
      assert.equal(kept.branch, 'staging');
      assert.equal(kept.result.outputDir, outputDir);
      assert.equal(readFileSync(join(outputDir, 'index.html'), 'utf8'), 'ok');

      const staged = await publish({ branch: 'dev', outputDir });
      assert.equal(staged.branch, 'dev');
      assert.equal(staged.result.outputDir, null);
      assert.equal(existsSync(staged.stageDir), false);
      assert.equal(existsSync(outputDir), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
