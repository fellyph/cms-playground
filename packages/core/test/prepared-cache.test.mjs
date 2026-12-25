import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  PREPARED_META_FILE,
  commitPreparedSite,
  createPreparedStagingDir,
  findPreparedSite,
  fingerprintFiles,
  removeDirForce,
} from '../src/index.js';
import { loadHotPackAsync, writeHotPack } from '../src/prepared-cache.js';

describe('@cms-playground/core prepared-cache', () => {
  it('commits, matches, and invalidates prepared site caches by bundle fingerprint', () => {
    const root = mkdtempSync(join(tmpdir(), 'cms-pg-prep-test-'));
    try {
      const cacheDir = join(root, 'cache');
      const bundleFile = join(root, 'bundle.zip');
      writeFileSync(bundleFile, 'zip-v1');

      const fp1 = fingerprintFiles([bundleFile]);
      assert.ok(fp1);
      assert.equal(fingerprintFiles([join(root, 'missing.zip')]), null);

      const stagingDir = createPreparedStagingDir(cacheDir);
      mkdirSync(join(stagingDir, 'sub'), { recursive: true });
      writeFileSync(join(stagingDir, 'sub', 'index.php'), '<?php echo "ok";');

      const committed = commitPreparedSite({
        stagingDir,
        cacheDir,
        cms: 'wp',
        version: 'latest',
        phpVersion: '8.4',
        fingerprint: fp1,
        bundleMeta: { version: 'latest' },
        credentials: { username: 'admin', password: 'secret-value' },
      });

      assert.equal(existsSync(stagingDir), false);
      assert.equal(existsSync(join(committed.preparedDir, 'sub', 'index.php')), true);

      const metaStat = statSync(join(committed.preparedDir, PREPARED_META_FILE));
      if (process.platform !== 'win32') {
        assert.equal(metaStat.mode & 0o077, 0);
      }

      const hit = findPreparedSite({
        cacheDir,
        cms: 'wp',
        version: 'latest',
        phpVersion: '8.4',
        fingerprint: fp1,
      });
      assert.ok(hit);
      assert.equal(hit.meta.credentials.password, 'secret-value');

      const miss = findPreparedSite({
        cacheDir,
        cms: 'wp',
        version: 'latest',
        phpVersion: '8.4',
        fingerprint: 'different-fingerprint',
      });
      assert.equal(miss, null);
    } finally {
      removeDirForce(root);
    }
  });

  it('treats a prepared site without usable credentials as a miss and rebuilds it', () => {
    const root = mkdtempSync(join(tmpdir(), 'cms-pg-prep-creds-'));
    const key = { cacheDir: join(root, 'cache'), cms: 'wp', version: 'latest', phpVersion: '8.4', fingerprint: 'fp' };
    const credentials = { username: 'admin', password: 'secret-value' };
    const commit = () =>
      commitPreparedSite({ ...key, stagingDir: createPreparedStagingDir(key.cacheDir), credentials });
    try {
      const { preparedDir, meta } = commit();

      for (const damaged of [null, undefined, {}, { username: 'admin' }, { password: 'secret-value' }]) {
        writeFileSync(join(preparedDir, PREPARED_META_FILE), JSON.stringify({ ...meta, credentials: damaged }));
        assert.equal(findPreparedSite(key), null);
      }

      commit();
      assert.deepEqual(findPreparedSite(key).meta.credentials, credentials);
    } finally {
      removeDirForce(root);
    }
  });

  it('round-trips hot lower-layer files, dirs, misses, and dir listings through writeHotPack and loadHotPackAsync', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cms-pg-hotpack-test-'));
    try {
      const recorder = {
        dirs: new Map([['sub', { mode: 0o40755, mtimeMs: 1700000000000 }]]),
        files: new Map([
          ['sub/app.php', { mode: 0o100644, size: 14, mtimeMs: 1700000000000, buf: Buffer.from('<?php echo 1;\n') }],
        ]),
        misses: new Set(['sub/missing.php']),
        dirEntries: new Map([['sub', ['app.php']]]),
      };

      writeHotPack(root, recorder);
      const loaded = await loadHotPackAsync(root);
      assert.ok(loaded);
      assert.equal(loaded.dirs.length, 1);
      assert.equal(loaded.files.length, 1);
      assert.deepEqual(loaded.misses, ['sub/missing.php']);
      assert.deepEqual(loaded.dirEntries, [['sub', ['app.php']]]);

      const [rel, , size, , offset] = loaded.files[0];
      assert.equal(rel, 'sub/app.php');
      assert.equal(loaded.data.subarray(offset, offset + size).toString('utf8'), '<?php echo 1;\n');
    } finally {
      removeDirForce(root);
    }
  });
});
