import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import {
  bootPhp,
  packZip,
  publishStatic,
  sha256File,
  startPlayground,
  syncRemoteSite,
} from '../src/index.js';

const INDEX_PHP = `<?php
$dbDir = __DIR__ . '/data';
if (!is_dir($dbDir)) {
    mkdir($dbDir, 0777, true);
}
$db = new PDO('sqlite:' . $dbDir . '/notes.sqlite');
$db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
$db->exec('PRAGMA journal_mode=WAL');
$db->exec('CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)');

$path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);

if ($_SERVER['REQUEST_METHOD'] === 'POST' && $path === '/notes') {
    $raw = file_get_contents('php://input');
    $payload = json_decode($raw ?: '{}', true);
    $body = is_array($payload) && isset($payload['body']) ? (string) $payload['body'] : 'untitled';
    $stmt = $db->prepare('INSERT INTO notes (body) VALUES (?)');
    $stmt->execute([$body]);
    header('Content-Type: application/json');
    echo json_encode(['ok' => true, 'id' => (int) $db->lastInsertId(), 'body' => $body]);
    exit;
}

if ($path === '/notes') {
    $rows = $db->query('SELECT id, body FROM notes ORDER BY id ASC')->fetchAll(PDO::FETCH_ASSOC);
    header('Content-Type: application/json');
    echo json_encode(['notes' => $rows]);
    exit;
}

header('Content-Type: text/html; charset=utf-8');
$count = (int) $db->query('SELECT COUNT(*) FROM notes')->fetchColumn();
echo '<!doctype html><html><body><h1>Notes (' . $count . ')</h1><a href="/notes">API</a></body></html>';
`;

function createSqliteTestAdapter() {
  return {
    name: 'test-sqlite-cms',
    label: 'Test SQLite CMS',
    defaultPhp: '8.4',
    supportedPhp: ['8.4'],
    defaultVersion: '1.0',
    adminPath: '/admin/',
    statePaths: ['data'],
    async resolveBundle() {
      return { version: '1.0' };
    },
    async configure({ php, documentRoot, site }) {
      if (!php.fileExists(`${documentRoot}/index.php`)) {
        php.writeFile(`${documentRoot}/index.php`, INDEX_PHP);
      }
      if (!site) {
        if (!php.fileExists(`${documentRoot}/data`)) {
          php.mkdir(`${documentRoot}/data`);
        }
        await php.run({
          code: `<?php
            $db = new PDO('sqlite:${documentRoot}/data/notes.sqlite');
            $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
            $db->exec('PRAGMA journal_mode=WAL');
            $db->exec('CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)');
            $db = null;
          `,
        });
      }
      return { username: 'admin' };
    },
    getFileNotFoundAction() {
      return { type: 'internal-redirect', uri: '/index.php' };
    },
  };
}

describe('@cms-playground/core remote mount, /__sync, syncRemoteSite, and spacefast static publish', () => {
  it('restores application files after a standalone pull that already populated public/index.php', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'cms-pg-public-restore-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const source = join(root, 'source');
    const site = join(root, 'site');
    const remoteMount = pathToFileURL(join(root, 'store')).href;
    const adapter = {
      name: 'test-public-restore',
      statePaths: ['public'],
      publicDir: 'public',
      cliEntrypoint: 'artisan',
      async resolveBundle() {
        const php = await bootPhp();
        try {
          php.mkdir('/bundle/public');
          php.writeFile('/bundle/public/index.php', '<?php echo "initial";');
          php.writeFile('/bundle/artisan', '<?php echo "restored";');
          return { zipBytes: await packZip(php, '/bundle') };
        } finally {
          php.exit();
        }
      },
      async configure() {},
    };
    mkdirSync(join(source, 'public'), { recursive: true });
    writeFileSync(join(source, 'public/index.php'), '<?php echo "saved";');
    await syncRemoteSite({ adapter, site: source, remoteMount, direction: 'push' });
    await syncRemoteSite({ adapter, site, remoteMount, direction: 'pull' });
    assert.equal(existsSync(join(site, 'artisan')), false);
    const instance = await startPlayground({ adapter, site, remoteMount, listen: false, quiet: true });
    t.after(() => instance.close());
    assert.equal((await instance.runCli()).stdout, 'restored');
    assert.equal(new TextDecoder().decode((await instance.dispatch({ url: '/' })).body), 'saved');
  });

  it('takes a consistent snapshot between PHP requests with two workers', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'cms-pg-workers-'));
    const site = join(root, 'site');
    const remoteMount = pathToFileURL(join(root, 'store')).href;
    const adapter = createSqliteTestAdapter();
    const instance = await startPlayground({ adapter, site, remoteMount, workers: 2, quiet: true, port: 0 });
    const release = join(site, 'release');
    t.after(async () => {
      writeFileSync(release, '');
      await instance.close();
      rmSync(root, { recursive: true, force: true });
    });

    writeFileSync(join(site, 'update.php'), `<?php
      $db = new PDO('sqlite:' . __DIR__ . '/data/notes.sqlite');
      $db->exec("INSERT INTO notes (body) VALUES ('first')");
      file_put_contents(__DIR__ . '/paused', '');
      $deadline = microtime(true) + 10;
      while (!file_exists(__DIR__ . '/release')) {
        if (microtime(true) >= $deadline) throw new Exception('Timed out waiting for release');
        usleep(10000);
        clearstatcache();
      }
      file_put_contents(__DIR__ . '/data/title.txt', 'first');
    `);
    writeFileSync(join(site, 'next.php'), `<?php file_put_contents(__DIR__ . '/data/title.txt', 'second');`);
    const update = fetch(instance.url + '/update.php');
    const deadline = Date.now() + 10000;
    while (!existsSync(join(site, 'paused')) && Date.now() < deadline) await delay(10);
    assert.ok(existsSync(join(site, 'paused')));
    const push = instance.triggerSync();
    const next = instance.dispatch({ url: instance.url + '/next.php' });
    try {
      assert.equal(await Promise.race([push.then(() => 'pushed'), delay(100, 'pending')]), 'pending');
    } finally {
      writeFileSync(release, '');
    }
    assert.equal((await update).status, 200);
    const { manifest } = await push;
    assert.equal((await next).status, 200);
    assert.equal(readFileSync(join(site, 'data/title.txt'), 'utf8'), 'second');

    const restored = join(root, 'restored');
    await syncRemoteSite({ adapter, remoteMount, site: restored, direction: 'pull' });
    for (const [path, entry] of Object.entries(manifest.files)) {
      assert.equal(sha256File(join(restored, path)), entry.sha256);
    }
    assert.equal(readFileSync(join(restored, 'data/title.txt'), 'utf8'), 'first');
    const copy = await startPlayground({ adapter, site: restored, port: 0, quiet: true });
    try {
      const { notes } = await (await fetch(copy.url + '/notes')).json();
      assert.deepEqual(notes.map((note) => note.body), ['first']);
    } finally {
      await copy.close();
    }
    await assert.rejects(instance.triggerSync({ direction: 'invalid' }), { code: 'invalid_sync_direction' });
    assert.equal((await fetch(instance.url + '/notes')).status, 200);
    assert.equal((await instance.triggerSync()).status, 'pushed');
  });

  it('excludes standalone writers from live sites and releases the lock after a failed sync', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'cms-pg-lock-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const site = join(root, 'site');
    const remoteMount = pathToFileURL(join(root, 'store')).href;
    const options = { adapter: createSqliteTestAdapter(), site, remoteMount, quiet: true };
    const instance = await startPlayground({ ...options, listen: false });
    try {
      for (const direction of ['pull', 'push', 'both']) {
        await assert.rejects(syncRemoteSite({ ...options, direction, force: true }), { code: 'site_locked' });
      }
      assert.equal(existsSync(join(root, 'store')), false);
      assert.equal((await instance.triggerSync()).status, 'pushed');
    } finally {
      await instance.close();
    }
    await assert.rejects(syncRemoteSite({ ...options, direction: 'invalid' }), { code: 'invalid_sync_direction' });
    assert.equal(existsSync(join(site, '.cms-playground.lock')), false);
    assert.equal((await syncRemoteSite({ ...options, direction: 'pull' })).status, 'pulled');
    const lock = join(site, '.cms-playground.lock');
    writeFileSync(lock, '');
    await assert.rejects(syncRemoteSite(options), { code: 'site_locked' });
    assert.equal(readFileSync(lock, 'utf8'), '');
  });

  it('keeps the temporary site when sync on exit conflicts and makes close idempotent', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'cms-pg-recover-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const remoteMount = pathToFileURL(join(root, 'store')).href;
    const adapter = createSqliteTestAdapter();
    const instance = await startPlayground({ adapter, remoteMount, quiet: true, syncOnExit: true });
    instance.php.writeFile('/var/www/html/data/unsynced.txt', 'local edit');

    const writer = join(root, 'writer');
    mkdirSync(join(writer, 'data'), { recursive: true });
    writeFileSync(join(writer, 'data/unsynced.txt'), 'remote edit');
    await syncRemoteSite({ adapter, remoteMount, site: writer });

    let recoveryPath;
    await assert.rejects(instance.close(), (error) => {
      assert.equal(error.code, 'remote_conflict');
      assert.equal(error.exitCode, 30);
      recoveryPath = error.recoveryPath;
      assert.ok(recoveryPath);
      t.after(() => rmSync(recoveryPath, { recursive: true, force: true }));
      return true;
    });
    await assert.rejects(instance.close(), { code: 'remote_conflict', recoveryPath });
    assert.equal(readFileSync(join(recoveryPath, 'data/unsynced.txt'), 'utf8'), 'local edit');
    await assert.rejects(fetch(instance.url));
    const reader = join(root, 'reader');
    await syncRemoteSite({ adapter, site: reader, direction: 'pull', remoteMount });
    assert.equal(readFileSync(join(reader, 'data/unsynced.txt'), 'utf8'), 'remote edit');
  });

  it('keeps unsynced edits on startup and aborts conflicting pulls before applying other files', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'cms-pg-reopen-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const adapter = createSqliteTestAdapter();
    const site = join(root, 'site');
    const writer = join(root, 'writer');
    const remoteMount = pathToFileURL(join(root, 'store')).href;
    const options = { adapter, site, remoteMount, quiet: true, listen: false };
    const sync = (direction) => syncRemoteSite({ adapter, site: writer, remoteMount, direction });
    const first = await startPlayground(options);
    try {
      writeFileSync(join(site, 'data/title'), 'original');
      writeFileSync(join(site, 'data/draft'), 'draft');
      await first.triggerSync();
    } finally {
      await first.close();
    }
    await sync('pull');
    writeFileSync(join(site, 'data/title'), 'local');
    rmSync(join(writer, 'data/draft'));
    await sync('push');
    const reopened = await startPlayground(options);
    try {
      assert.equal(readFileSync(join(site, 'data/title'), 'utf8'), 'local');
      assert.equal(existsSync(join(site, 'data/draft')), false);
    } finally {
      await reopened.close();
    }
    writeFileSync(join(writer, 'data/title'), 'remote');
    writeFileSync(join(writer, 'data/addition'), 'new');
    await sync('push');
    await assert.rejects(startPlayground(options), { code: 'remote_conflict' });
    assert.equal(readFileSync(join(site, 'data/title'), 'utf8'), 'local');
    assert.equal(existsSync(join(site, 'data/addition')), false);
  });

  it('rejects a malformed /__sync body without changing the remote', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'cms-pg-sync-body-'));
    const store = join(root, 'store');
    const instance = await startPlayground({
      adapter: createSqliteTestAdapter(),
      remoteMount: pathToFileURL(store).href,
      quiet: true,
      port: 0,
    });
    t.after(async () => {
      await instance.close();
      rmSync(root, { recursive: true, force: true });
    });
    const sync = async (body) => {
      const response = await fetch(instance.syncUrl, { method: 'POST', body });
      return { status: response.status, ...(await response.json()) };
    };

    for (const body of ['{', 'null', '[]', '"push"', '{"force":"false"}', '{"force":null}', '{"dryRun":"false"}', '{"dryRun":1}',
      '{"dryRun":null}']) {
      const rejected = await sync(body);
      assert.equal(rejected.status, 400, body);
      assert.equal(rejected.ok, false);
      assert.equal(rejected.code, 'invalid_sync_request');
    }
    for (const body of ['{"direction":"sideways"}', '{"direction":null}']) {
      assert.equal((await sync(body)).code, 'invalid_sync_direction');
    }
    assert.equal(existsSync(store), false);

    assert.equal((await sync('{"dryRun":true,"message":null}')).dryRun, true);
    assert.equal(existsSync(store), false);
    const pushed = await fetch(instance.syncUrl, { method: 'POST' });
    assert.equal((await pushed.json()).status, 'pushed');
  });

  it('syncs SQLite state across live PHP-WASM instances via /__sync and syncOnExit', async () => {
    const workRoot = mkdtempSync(join(tmpdir(), 'cms-pg-remote-e2e-'));
    const bucketDir = join(workRoot, 'remote-bucket');
    mkdirSync(bucketDir, { recursive: true });
    const remoteSpec = `file://${bucketDir}#main`;
    const adapter = createSqliteTestAdapter();

    let pg1 = null;
    let pg2 = null;
    let pg3 = null;

    try {
      // Instance #1: empty remote -> create SQLite record -> POST /__sync -> verify GET /__sync dirty: false.
      pg1 = await startPlayground({
        adapter,
        port: 0,
        remoteMount: remoteSpec,
        quiet: true,
      });

      assert.equal(pg1.syncUrl, `${pg1.url}/__sync`);
      assert.equal(pg1.remoteMount.provider, 'file');
      assert.equal(pg1.remoteMount.branch, 'main');
      assert.equal(typeof pg1.triggerSync, 'function');

      const postNote1 = await fetch(`${pg1.url}/notes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body: 'hello-from-instance-1' }),
      });
      assert.equal(postNote1.status, 200);

      // Method not allowed check on /__sync
      const delSync = await fetch(pg1.syncUrl, { method: 'DELETE' });
      assert.equal(delSync.status, 405);

      // Push via POST /__sync
      const syncPushRes = await fetch(pg1.syncUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ direction: 'push', message: 'first sync' }),
      });
      assert.equal(syncPushRes.status, 200);
      const syncPushJson = await syncPushRes.json();
      assert.equal(syncPushJson.status, 'pushed');
      assert.ok(syncPushJson.filesPushed >= 1);

      // GET /__sync should now report dirty: false
      const syncStatusRes = await fetch(pg1.syncUrl);
      assert.equal(syncStatusRes.status, 200);
      const syncStatusJson = await syncStatusRes.json();
      assert.equal(syncStatusJson.enabled, true);
      assert.equal(syncStatusJson.dirty, false);
      assert.equal(syncStatusJson.diff.hasChanges, false);

      await pg1.close();
      pg1 = null;

      // Instance #2: fresh temp dir + SAME remoteMount -> must see record written in instance #1.
      pg2 = await startPlayground({
        adapter,
        port: 0,
        remoteMount: remoteSpec,
        syncOnExit: true,
        quiet: true,
      });

      const notesRes2 = await fetch(`${pg2.url}/notes`);
      assert.equal(notesRes2.status, 200);
      const notesJson2 = await notesRes2.json();
      assert.deepEqual(
        notesJson2.notes.map((n) => n.body),
        ['hello-from-instance-1']
      );

      // Modify DB in instance #2 and rely on syncOnExit: true when closing.
      const postNote2 = await fetch(`${pg2.url}/notes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body: 'saved-on-exit-from-instance-2' }),
      });
      assert.equal(postNote2.status, 200);

      await pg2.close();
      pg2 = null;

      // Instance #3: fresh temp dir -> verify syncOnExit persisted the second record to the remote bucket.
      pg3 = await startPlayground({
        adapter,
        port: 0,
        remoteMount: remoteSpec,
        quiet: true,
      });

      const notesRes3 = await fetch(`${pg3.url}/notes`);
      assert.equal(notesRes3.status, 200);
      const notesJson3 = await notesRes3.json();
      assert.deepEqual(
        notesJson3.notes.map((n) => n.body),
        ['hello-from-instance-1', 'saved-on-exit-from-instance-2']
      );
    } finally {
      await pg1?.close();
      await pg2?.close();
      await pg3?.close();
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  it('previews changed and unchanged transfers without touching the site or file store', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'cms-pg-preview-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const remoteMount = pathToFileURL(join(root, 'store')).href;
    const writer = join(root, 'writer');
    const reader = join(root, 'reader');
    const sync = (site, direction, dryRun) => syncRemoteSite({
      site, direction, dryRun, remoteMount, adapter: { name: 'kirby' },
    });

    function snapshot() {
      return ['', ...readdirSync(root, { recursive: true }).sort()].map((name) => {
        const path = join(root, name);
        const stat = statSync(path, { bigint: true });
        return [name, stat.ino, stat.mtimeNs, stat.isFile() ? readFileSync(path) : null];
      });
    }

    async function previewThenApply(site, direction, changed) {
      const before = snapshot();
      const plan = await sync(site, direction, true);
      assert.deepEqual(snapshot(), before, `${direction} preview changed files`);
      assert.equal(plan.dryRun, true);
      assert.equal(plan.diff.hasChanges, changed);
      const applied = await sync(site, direction, false);
      assert.deepEqual(applied.diff, plan.diff);
    }

    mkdirSync(join(writer, 'content'), { recursive: true });
    writeFileSync(join(writer, 'content/site.txt'), 'original');
    await previewThenApply(writer, 'push', true);
    await previewThenApply(reader, 'pull', true);
    await previewThenApply(writer, 'push', false);
    await previewThenApply(reader, 'pull', false);

    writeFileSync(join(writer, 'content/site.txt'), 'updated');
    await previewThenApply(writer, 'push', true);
    await previewThenApply(reader, 'pull', true);
    assert.equal(readFileSync(join(reader, 'content/site.txt'), 'utf8'), 'updated');
  });

  it('supports standalone syncRemoteSite (pull, status, push) and validates required options', async () => {
    const workRoot = mkdtempSync(join(tmpdir(), 'cms-pg-sync-standalone-'));
    const bucketDir = join(workRoot, 'bucket');
    const siteA = join(workRoot, 'site-a');
    const siteB = join(workRoot, 'site-b');
    mkdirSync(bucketDir, { recursive: true });
    mkdirSync(join(siteA, 'data'), { recursive: true });

    const remoteSpec = `file://${bucketDir}#staging`;
    const adapter = createSqliteTestAdapter();

    try {
      await assert.rejects(
        () => syncRemoteSite({ adapter, site: siteA, direction: 'push' }),
        (err) => err?.code === 'missing_option'
      );

      await assert.rejects(
        () => syncRemoteSite({ adapter, remoteMount: remoteSpec, direction: 'push' }),
        (err) => err?.code === 'missing_option'
      );

      await assert.rejects(
        () => syncRemoteSite({ adapter, remoteMount: remoteSpec, direction: 'status' }),
        (err) => err?.code === 'missing_option'
      );

      writeFileSync(join(siteA, 'data', 'state.txt'), 'v1');

      const statusBefore = await syncRemoteSite({
        adapter,
        remoteMount: remoteSpec,
        site: siteA,
        direction: 'status',
      });
      assert.equal(statusBefore.status, 'status');
      assert.equal(statusBefore.dirty, true);
      assert.deepEqual(statusBefore.diff.added, ['data/state.txt']);

      const pushRes = await syncRemoteSite({
        adapter,
        remoteMount: remoteSpec,
        site: siteA,
        direction: 'push',
        message: 'initial upload',
      });
      assert.equal(pushRes.status, 'pushed');
      assert.equal(pushRes.filesPushed, 1);

      const statusAfter = await syncRemoteSite({
        adapter,
        remoteMount: remoteSpec,
        site: siteA,
        direction: 'status',
      });
      assert.equal(statusAfter.dirty, false);

      // Pull into non-existent siteB directory (should auto-create siteB)
      const pullRes = await syncRemoteSite({
        adapter,
        remoteMount: remoteSpec,
        site: siteB,
        direction: 'pull',
      });
      assert.equal(pullRes.status, 'pulled');
      assert.equal(existsSync(join(siteB, 'data', 'state.txt')), true);
      assert.equal(readFileSync(join(siteB, 'data', 'state.txt'), 'utf8'), 'v1');
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  it('installs core and restores saved files before configuring temporary and persistent sites', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'cms-pg-setup-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const remoteMount = pathToFileURL(join(root, 'store')).href;
    const source = join(root, 'source');
    mkdirSync(join(source, 'data'), { recursive: true });
    writeFileSync(join(source, 'data/title.txt'), 'saved');

    const php = await bootPhp({ phpVersion: '8.4' });
    let zipBytes;
    try {
      php.mkdir('/tmp/bundle/cms/data');
      php.writeFile('/tmp/bundle/cms/index.php', '<?php echo file_get_contents(__DIR__ . "/data/title.txt");');
      php.writeFile('/tmp/bundle/cms/data/sample.txt', 'starter content');
      zipBytes = await packZip(php, '/tmp/bundle');
    } finally {
      php.exit();
    }

    let configuredSite;
    let installs = 0;
    const adapter = {
      ...createSqliteTestAdapter(),
      async resolveBundle() {
        installs++;
        return { version: '1.0', zipBytes };
      },
      async configure({ php, documentRoot, site, remote }) {
        assert.ok(remote);
        assert.ok(php.fileExists(`${documentRoot}/index.php`));
        assert.equal(php.readFileAsText(`${documentRoot}/data/title.txt`), 'saved');
        assert.equal(php.fileExists(`${documentRoot}/data/sample.txt`), false);
        configuredSite = site;
      },
    };
    await syncRemoteSite({ adapter, remoteMount, site: source, direction: 'push' });
    const persistent = join(root, 'persistent');
    for (const site of [undefined, persistent, persistent]) {
      const instance = await startPlayground({ adapter, remoteMount, site, port: 0, quiet: true });
      try {
        assert.ok(configuredSite);
        if (site) assert.equal(configuredSite, site);
        assert.equal(await (await fetch(instance.url)).text(), 'saved');
      } finally {
        await instance.close();
      }
      assert.equal(existsSync(configuredSite), Boolean(site));
    }
    assert.equal(installs, 2, 'reopening a persistent site should reuse its core');
  });

  it('publishes static site via publishStatic with target=spacefast and injected execFile', async () => {
    const adapter = createSqliteTestAdapter();
    const capturedCalls = [];

    const mockExecFile = async (cmd, args, opts) => {
      capturedCalls.push({ cmd, args, opts });
      return {
        stdout: JSON.stringify({
          spaceId: 'spc_test_123',
          spaceSlug: 'my-cms-site',
          versionId: 'ver_abc_456',
          url: 'https://my-cms-site.spacefast.app',
          versionUrl: 'https://ver-abc-456--my-cms-site.spacefast.app',
        }),
        stderr: '',
      };
    };

    const result = await publishStatic({
      adapter,
      target: 'spacefast',
      space: 'my-cms-site',
      team: 'acme',
      access: 'public',
      branch: 'main',
      message: 'Release static build',
      dryRun: true,
      execFile: mockExecFile,
      quiet: true,
    });

    assert.equal(capturedCalls.length, 1);
    const { cmd, args } = capturedCalls[0];
    assert.equal(cmd, 'sf');
    assert.equal(args[0], 'publish');
    assert.ok(args.includes('--mode'));
    assert.equal(args[args.indexOf('--mode') + 1], 'website');
    assert.ok(args.includes('--space'));
    assert.equal(args[args.indexOf('--space') + 1], 'my-cms-site');
    assert.ok(args.includes('--team'));
    assert.equal(args[args.indexOf('--team') + 1], 'acme');
    assert.ok(args.includes('--access'));
    assert.equal(args[args.indexOf('--access') + 1], 'public');
    assert.ok(args.includes('--git-branch'));
    assert.equal(args[args.indexOf('--git-branch') + 1], 'main');
    assert.ok(args.includes('--message'));
    assert.equal(args[args.indexOf('--message') + 1], 'Release static build');
    assert.ok(args.includes('--dry-run'));
    assert.ok(args.includes('--json'));

    assert.equal(result.target, 'spacefast');
    assert.equal(result.url, 'https://my-cms-site.spacefast.app');
    assert.equal(result.versionUrl, 'https://ver-abc-456--my-cms-site.spacefast.app');
    assert.equal(result.versionId, 'ver_abc_456');
    assert.equal(result.spaceId, 'spc_test_123');
    assert.equal(result.dryRun, true);
    assert.ok(result.filesWritten >= 1);
  });
});
