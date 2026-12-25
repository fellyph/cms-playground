import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PlaygroundError, createWorkerPool, resolveWorkerCount, startPlayground } from '@cms-playground/core';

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

describe('single-worker createWorkerPool', () => {
  it('sends requests to the primary handler one at a time and without starting a thread', async () => {
    const received = [];
    let active = 0;
    const pool = await createWorkerPool({
      count: 1,
      primaryHandler: {
        async request({ url, body }) {
          active++;
          assert.equal(active, 1);
          await new Promise((resolve) => setImmediate(resolve));
          active--;
          received.push([url, body && Buffer.from(body).toString()]);
          return { httpStatusCode: 201, headers: { 'x-from': ['primary'] }, bytes: Buffer.from(url) };
        },
      },
    });
    const responses = await Promise.all([
      pool.dispatchPhp({ url: '/a', method: 'POST', headers: {}, body: Buffer.from('a=1') }),
      pool.dispatchPhp({ url: '/b', method: 'GET', headers: {} }),
    ]);
    await pool.close();

    assert.equal(pool.size, 1);
    assert.deepEqual(received, [['/a', 'a=1'], ['/b', undefined]]);
    assert.deepEqual(responses[0], {
      status: 201,
      headers: { 'x-from': ['primary'] },
      body: Buffer.from('/a'),
      isStatic: false,
    });
    await assert.rejects(() => pool.dispatchPhp({ url: '/c' }), /closed/);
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
