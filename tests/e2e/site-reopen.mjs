import assert from 'node:assert/strict';
import { join } from 'node:path';
import { startPlayground } from '@cms-playground/core';
import { ensureBuiltinAdapter } from '@cms-playground/cli';
import { createTempDir, getFreePort } from './helpers.mjs';

export async function checkSiteReopen(cms) {
  const tmp = createTempDir('cms-reopen-');
  const options = { adapter: await ensureBuiltinAdapter(cms), site: join(tmp.dir, 'site'), quiet: true };
  let original;
  let reopened;
  try {
    original = await startPlayground({ ...options, reset: true, port: 0 });
    // The first server still holds its port, so this one is different.
    const port = await getFreePort();
    await original.close();

    reopened = await startPlayground({ ...options, port });
    const page = await fetch(reopened.url, { redirect: 'manual' });
    assert.equal(page.status, 200, page.headers.get('location') ?? undefined);
    assert.ok(!(await page.text()).includes(original.url), 'The reopened homepage links to the old port');
  } finally {
    await reopened?.close();
    await original?.close();
    tmp.cleanup();
  }
}
