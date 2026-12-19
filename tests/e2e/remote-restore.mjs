import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRemoteSyncSession, removeDirForce, startPlayground } from '@cms-playground/core';
import { ensureBuiltinAdapter } from '@cms-playground/cli';

export async function checkRemoteRestore(cms, step) {
  const adapter = await ensureBuiltinAdapter(cms);
  const dir = mkdtempSync(join(tmpdir(), 'cms-restore-'));
  const remoteMount = pathToFileURL(join(dir, 'store')).href;
  const options = { adapter, remoteMount, quiet: true, port: 0 };
  const blueprintSource = join(dir, 'seed.json');
  writeFileSync(blueprintSource, JSON.stringify({ steps: [step] }));
  let original;
  let restored;
  try {
    if (cms === 'typo3') {
      // Older versions pushed an empty manifest. It must still run the installer.
      const empty = createRemoteSyncSession({ adapter, remoteMount, siteDir: join(dir, 'empty') });
      await empty.push();
    }
    original = await startPlayground({ ...options, site: join(dir, 'original'), blueprintSource });
    const home = await fetch(original.url, { redirect: 'manual' });
    assert.equal(home.status, 200);
    assert.match(await home.text(), /Saved headline/);
    const push = await original.triggerSync({ direction: 'push' });
    assert.ok(push.filesPushed > 0);
    if (cms === 'typo3') {
      const files = Object.keys(push.manifest.files);
      assert.ok(files.includes('typo3conf/system/settings.php'));
      assert.ok(files.includes('typo3conf/sites/main/config.yaml'));
      assert.ok(files.includes('typo3conf/PackageStates.php'));
      assert.ok(files.some((file) => /^typo3conf\/cms-.+\.sqlite$/.test(file)), files.join(', '));
    }

    const destination = join(dir, 'restored');
    assert.equal(existsSync(destination), false);
    restored = await startPlayground({ ...options, site: destination });
    assert.equal(restored.remoteMount.lastRevision, push.manifest.revision);
    assert.ok(
      existsSync(join(destination, 'index.php')) || existsSync(join(destination, 'public/index.php')),
      `${cms} restore is missing its PHP entry point`
    );
    assert.notEqual(restored.port, original.port);
    const page = await fetch(restored.url, { redirect: 'manual' });
    assert.equal(page.status, 200, page.headers.get('location') ?? undefined);
    const html = await page.text();
    assert.match(html, /Saved headline/);
    assert.ok(!html.includes(original.url), 'The restored homepage links to the old server');
  } finally {
    await restored?.close();
    await original?.close();
    removeDirForce(dir);
  }
}
