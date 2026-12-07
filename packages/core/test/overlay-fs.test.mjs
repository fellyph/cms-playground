import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DOCUMENT_ROOT, bootPhp, runPhpCode } from '../src/index.js';
import { createOverlayFsMountHandler, removeDirForce } from '../src/overlay-fs.js';

describe('@cms-playground/core overlay-fs', () => {
  it('reads lower files, isolates writes/deletes/renames/SQLite to upper, and leaves lower untouched', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cms-pg-overlay-test-'));
    const lowerDir = join(root, 'lower');
    const upperDir = join(root, 'upper');
    mkdirSync(join(lowerDir, 'sub'), { recursive: true });
    writeFileSync(join(lowerDir, 'hello.txt'), 'lower-hello');
    writeFileSync(join(lowerDir, 'sub', 'keep.txt'), 'keep');
    writeFileSync(join(lowerDir, 'sub', 'remove.txt'), 'remove-me');
    writeFileSync(join(lowerDir, 'rename-src.txt'), 'moved-content');

    const php = await bootPhp({ phpVersion: '8.4' });
    try {
      await php.mount(DOCUMENT_ROOT, createOverlayFsMountHandler(lowerDir, upperDir));
      php.chdir(DOCUMENT_ROOT);

      const res = await runPhpCode(
        php,
        `
        $out = [];
        $out['lower_read'] = file_get_contents('/var/www/html/hello.txt');

        // Copy-on-write modify existing lower file
        file_put_contents('/var/www/html/hello.txt', 'upper-hello');
        $out['upper_read'] = file_get_contents('/var/www/html/hello.txt');

        // Unlink lower file (whiteout)
        unlink('/var/www/html/sub/remove.txt');
        $out['removed_exists'] = file_exists('/var/www/html/sub/remove.txt');
        $entries = array_values(array_diff(scandir('/var/www/html/sub'), ['.', '..']));
        $out['sub_entries'] = $entries;

        // Rename lower file
        rename('/var/www/html/rename-src.txt', '/var/www/html/rename-dst.txt');
        $out['src_exists'] = file_exists('/var/www/html/rename-src.txt');
        $out['dst_content'] = file_get_contents('/var/www/html/rename-dst.txt');

        // Create and query SQLite DB on overlay
        $db = new PDO('sqlite:/var/www/html/test.sqlite');
        $db->exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
        $db->exec("INSERT INTO items (name) VALUES ('alpha'), ('beta')");
        $out['sqlite_count'] = (int) $db->query('SELECT COUNT(*) FROM items')->fetchColumn();

        echo json_encode($out);
        `
      );

      const parsed = JSON.parse(res.text);
      assert.equal(parsed.lower_read, 'lower-hello');
      assert.equal(parsed.upper_read, 'upper-hello');
      assert.equal(parsed.removed_exists, false);
      assert.deepEqual(parsed.sub_entries, ['keep.txt']);
      assert.equal(parsed.src_exists, false);
      assert.equal(parsed.dst_content, 'moved-content');
      assert.equal(parsed.sqlite_count, 2);

      // Lower directory must be 100% untouched.
      assert.equal(readFileSync(join(lowerDir, 'hello.txt'), 'utf8'), 'lower-hello');
      assert.equal(existsSync(join(lowerDir, 'sub', 'remove.txt')), true);
      assert.equal(existsSync(join(lowerDir, 'rename-src.txt')), true);
      assert.equal(existsSync(join(lowerDir, 'rename-dst.txt')), false);
      assert.equal(existsSync(join(lowerDir, 'test.sqlite')), false);
    } finally {
      php.exit();
      removeDirForce(root);
    }
  });
});
