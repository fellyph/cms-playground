import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PlaygroundError, resolveWorkerCount, startPlayground } from '@cms-playground/core';

describe('resolveWorkerCount', () => {
  it('defaults to 1 when omitted or empty', () => {
    assert.equal(resolveWorkerCount(undefined), 1);
    assert.equal(resolveWorkerCount(null), 1);
    assert.equal(resolveWorkerCount(''), 1);
  });

  it('accepts positive integers up to 32 and "auto"', () => {
    assert.equal(resolveWorkerCount(1), 1);
    assert.equal(resolveWorkerCount('4'), 4);
    assert.equal(resolveWorkerCount(8), 8);
    const autoCount = resolveWorkerCount('auto');
    assert.ok(Number.isInteger(autoCount) && autoCount >= 1 && autoCount <= 6);
  });

  it('rejects invalid worker counts with PlaygroundError', () => {
    for (const bad of ['0', 0, -2, '33', 'invalid', '1.5']) {
      assert.throws(() => resolveWorkerCount(bad), PlaygroundError);
    }
  });
});

describe('multi-worker startPlayground pool', () => {
  it('serves concurrent HTTP requests and internal redirects across multiple PHP-WASM workers', async () => {
    const testAdapter = {
      name: 'worker-test',
      label: 'Worker Test',
      defaultPhp: '8.4',
      supportedPhp: ['8.4'],
      defaultVersion: '1.0',
      async resolveBundle() {
        return { version: '1.0' };
      },
      async configure({ php, documentRoot }) {
        php.writeFile(
          `${documentRoot}/index.php`,
          `<?php
header('Content-Type: application/json');
echo json_encode([
  'uri' => $_SERVER['REQUEST_URI'] ?? '/',
  'pid' => getmypid(),
  'ok' => true,
]);
`
        );
        return { username: 'admin', password: 'secret' };
      },
      getFileNotFoundAction(relativePath) {
        if (relativePath.endsWith('.php')) {
          return { type: '404' };
        }
        return { type: 'internal-redirect', uri: '/index.php' };
      },
    };

    const instance = await startPlayground({
      adapter: testAdapter,
      port: 0,
      workers: 3,
      quiet: true,
    });

    try {
      assert.equal(instance.workers, 3);

      // Fire 9 concurrent requests (including pretty-URL internal redirects)
      const paths = Array.from({ length: 9 }, (_, i) => (i % 2 === 0 ? `/?req=${i}` : `/pretty/route/${i}`));
      const responses = await Promise.all(
        paths.map(async (p) => {
          const res = await fetch(`${instance.url}${p}`);
          assert.equal(res.status, 200, `Expected 200 for ${p}`);
          const json = await res.json();
          assert.equal(json.ok, true);
          assert.equal(json.uri, p);
          return json;
        })
      );

      assert.equal(responses.length, 9);

      // Verify missing .php still returns 404 via adapter.getFileNotFoundAction
      const missingRes = await fetch(`${instance.url}/does-not-exist.php`);
      assert.equal(missingRes.status, 404);
    } finally {
      await instance.close();
    }
  });
});
