import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { removeDirForce, writeFileAtomic } from '../src/index.js';

const isWindows = process.platform === 'win32';

describe('@cms-playground/core files', () => {
  it('writes through missing parent directories and applies the requested mode', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'cms-pg-files-'));
    t.after(() => removeDirForce(root));
    const dest = join(root, 'a', 'b', 'config.json');

    writeFileAtomic(dest, '{"v":1}', { mode: 0o666 });
    assert.equal(readFileSync(dest, 'utf8'), '{"v":1}');
    if (!isWindows) {
      assert.equal(statSync(dest).mode & 0o777, 0o666);
    }

    writeFileAtomic(dest, new Uint8Array([111, 107]));
    assert.equal(readFileSync(dest, 'utf8'), 'ok');
  });

  it('leaves the destination alone and no temporary file behind when the write fails', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'cms-pg-files-'));
    t.after(() => removeDirForce(root));
    mkdirSync(join(root, 'taken', 'child'), { recursive: true });

    assert.throws(() => writeFileAtomic(join(root, 'taken'), 'data'));
    assert.deepEqual(readdirSync(root), ['taken']);
    assert.ok(existsSync(join(root, 'taken', 'child')));
  });

  it('deletes read-only directories without touching what their symlinks point to', { skip: isWindows }, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'cms-pg-files-'));
    t.after(() => removeDirForce(root));
    const outside = join(root, 'outside.txt');
    writeFileSync(outside, 'keep');
    chmodSync(outside, 0o444);
    const site = join(root, 'site');
    const locked = join(site, 'sites', 'default');
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, 'settings.php'), '<?php');
    symlinkSync(outside, join(locked, 'link'));
    chmodSync(join(locked, 'settings.php'), 0o444);
    chmodSync(locked, 0o555);

    removeDirForce(site);

    assert.equal(existsSync(site), false);
    assert.equal(readFileSync(outside, 'utf8'), 'keep');
    assert.equal(statSync(outside).mode & 0o777, 0o444);
  });
});
