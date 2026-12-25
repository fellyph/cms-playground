import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { EXIT_CODES } from '@cms-playground/core';
import { parseCliArgs } from '../src/cli.js';
import { extractPhpErrors, fetchPlaygroundPage, summarizeHtmlBody } from '../src/fetch.js';

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'cms-playground-fetch-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function mockInstance(dispatch, onClose = () => {}) {
  return {
    url: 'http://127.0.0.1:9999',
    version: '5.4',
    phpVersion: '8.4',
    dispatch,
    close: async () => onClose(),
  };
}

const mockAdapter = {
  name: 'joomla',
  label: 'Joomla',
  defaultVersion: '5.4',
  defaultPhp: '8.4',
};

describe('@cms-playground/cli fetch command', () => {
  it('parses fetch [path] with --status, --headers, --output, --verify-status, and --fail-on-php-error', () => {
    const parsed = parseCliArgs([
      'fetch',
      '/administrator',
      '--joomla',
      '--auto-mount',
      '--status',
      '--headers',
      '--output=./page.html',
      '--verify-status=200',
      '--fail-on-php-error',
      '--json',
    ]);

    assert.equal(parsed.command, 'fetch');
    assert.equal(parsed.subcommand, '/administrator');
    assert.equal(parsed.cms, 'joomla');
    assert.equal(parsed.options.autoMount, true);
    assert.equal(parsed.options.status, true);
    assert.equal(parsed.options.headers, true);
    assert.equal(parsed.options.output, './page.html');
    assert.equal(parsed.options.verifyStatus, 200);
    assert.equal(parsed.options.failOnPhpError, true);
    assert.equal(parsed.options.json, true);

    assert.throws(
      () => parseCliArgs(['fetch', '--joomla', '--verify-status=999']),
      (err) => err.exitCode === EXIT_CODES.VALIDATION
    );
  });

  it('extracts unique PHP error lines cleanly', () => {
    const errors = extractPhpErrors(
      'Notice: Undefined variable $x in /a.php on line 2\n' +
        'Fatal error: Call to undefined function foo() in /a.php on line 5\n' +
        'Notice: Undefined variable $x in /a.php on line 2\n'
    );
    assert.equal(errors.length, 2);
    assert.match(errors[0], /Notice: Undefined variable/);
    assert.match(errors[1], /Fatal error: Call to undefined function/);
  });

  it('fetches a route, writes --output, returns headers when requested, and always closes instance', async () => {
    const dir = makeTempDir();
    const outFile = join(dir, 'nested', 'out.html');
    let closed = false;

    const { result } = await fetchPlaygroundPage({
      adapter: mockAdapter,
      path: 'hello',
      showHeaders: true,
      outputPath: outFile,
      verifyStatus: 200,
      failOnPhpError: true,
      log: () => {},
      startPlaygroundImpl: async () =>
        mockInstance(
          async ({ url }) => {
            assert.equal(url, '/hello');
            return {
              status: 200,
              headers: { 'Content-Type': ['text/html; charset=utf-8'] },
              body: Buffer.from('<h1>OK</h1>'),
            };
          },
          () => {
            closed = true;
          }
        ),
    });

    assert.equal(closed, true);
    assert.equal(result.path, '/hello');
    assert.equal(result.status, 200);
    assert.equal(result.statusText, 'OK');
    assert.equal(result.bytes, 11);
    assert.equal(result.output, outFile);
    assert.equal(result.headers['content-type'], 'text/html; charset=utf-8');
    assert.deepEqual(result.phpErrors, []);
    assert.equal(existsSync(outFile), true);
    assert.equal(readFileSync(outFile, 'utf8'), '<h1>OK</h1>');
  });

  it('throws on --verify-status mismatch and --fail-on-php-error while still closing instance', async () => {
    let closeCount = 0;
    const startWith = (response) => async () =>
      mockInstance(async () => ({ headers: {}, ...response }), () => {
        closeCount++;
      });

    await assert.rejects(
      () =>
        fetchPlaygroundPage({
          adapter: mockAdapter,
          path: '/missing',
          verifyStatus: 200,
          log: () => {},
          startPlaygroundImpl: startWith({ status: 404, body: Buffer.from('Not Found') }),
        }),
      (err) => err.code === 'fetch_status_mismatch' && err.exitCode === EXIT_CODES.UNKNOWN
    );

    await assert.rejects(
      () =>
        fetchPlaygroundPage({
          adapter: mockAdapter,
          path: '/',
          verifyStatus: 200,
          failOnPhpError: true,
          log: () => {},
          startPlaygroundImpl: startWith({
            status: 200,
            body: Buffer.from('Warning: Division by zero in /index.php on line 3'),
          }),
        }),
      (err) => err.code === 'php_error_detected' && err.exitCode === EXIT_CODES.UNKNOWN
    );

    assert.equal(closeCount, 2);
  });

  it('forwards --reset, --method, --header, --data, and supports --body output', async () => {
    const parsed = parseCliArgs([
      'fetch',
      '/api/items',
      '--joomla',
      '--site=./my-site',
      '--reset',
      '--body',
      '--method=post',
      '--header=Content-Type: application/json',
      '--header=X-Test: one',
      '--data={"name":"demo"}',
    ]);

    assert.equal(parsed.options.reset, true);
    assert.equal(parsed.options.body, true);
    assert.equal(parsed.options.method, 'POST');
    assert.deepEqual(parsed.options.requestHeaders, {
      'content-type': 'application/json',
      'x-test': 'one',
    });
    assert.equal(parsed.options.data, '{"name":"demo"}');

    assert.throws(
      () => parseCliArgs(['fetch', '--joomla', '--header=InvalidHeader']),
      (err) => err.exitCode === EXIT_CODES.VALIDATION
    );
    assert.throws(
      () => parseCliArgs(['fetch', '--joomla', '--method=123']),
      (err) => err.exitCode === EXIT_CODES.VALIDATION
    );

    let capturedStartOpts = null;
    let capturedRequest = null;

    const { result, bodyText } = await fetchPlaygroundPage({
      adapter: mockAdapter,
      path: '/api/items',
      method: parsed.options.method,
      requestHeaders: parsed.options.requestHeaders,
      requestBody: parsed.options.data,
      site: './my-site',
      reset: parsed.options.reset,
      showBody: parsed.options.body,
      log: () => {},
      startPlaygroundImpl: async (opts) => {
        capturedStartOpts = opts;
        return mockInstance(async (request) => {
          capturedRequest = request;
          return {
            status: 201,
            headers: { 'content-type': ['application/json'] },
            body: Buffer.from('{"created":true}'),
          };
        });
      },
    });

    assert.equal(capturedStartOpts.reset, true);
    assert.equal(capturedRequest.method, 'POST');
    assert.equal(capturedRequest.headers['x-test'], 'one');
    assert.equal(capturedRequest.headers.host, '127.0.0.1:9999');
    assert.equal(capturedRequest.body.toString(), '{"name":"demo"}');
    assert.equal(result.method, 'POST');
    assert.equal(result.body, '{"created":true}');
    assert.equal(bodyText, '{"created":true}');
  });

  it('follows same-origin redirects as GET and stops at an external location', async () => {
    const requests = [];
    const locations = { '/start': '/next?step=2', '/next?step=2': 'https://example.com/away' };
    const { result } = await fetchPlaygroundPage({
      adapter: mockAdapter,
      path: '/start',
      method: 'POST',
      requestBody: 'a=1',
      showHeaders: true,
      log: () => {},
      startPlaygroundImpl: async () =>
        mockInstance(async ({ url, method, body }) => {
          requests.push([method, url, body?.toString()]);
          return { status: 302, headers: { location: [locations[url]] }, body: null };
        }),
    });

    assert.deepEqual(requests, [
      ['POST', '/start', 'a=1'],
      ['GET', '/next?step=2', undefined],
    ]);
    assert.equal(result.status, 302);
    assert.equal(result.headers.location, 'https://example.com/away');
    assert.equal(result.bytes, 0);
  });

  it('summarizes HTML title and bounded excerpt via summarizeHtmlBody and --summary', async () => {
    const html = `<!doctype html><html><head><title>Joomla &amp; Demo</title><style>body{color:red}</style></head><body><script>var x=1;</script><h1>Welcome</h1><p>Hello ${'world '.repeat(100)}</p></body></html>`;
    const summary = summarizeHtmlBody(html, { maxExcerptChars: 80 });
    assert.equal(summary.title, 'Joomla & Demo');
    assert.ok(summary.excerpt.startsWith('Welcome Hello world'));
    assert.ok(summary.excerpt.endsWith('...'));
    assert.equal(summary.excerpt.includes('color:red'), false);
    assert.equal(summary.excerpt.includes('var x=1'), false);

    const parsed = parseCliArgs(['fetch', '/', '--joomla', '--summary', '--json']);
    assert.equal(parsed.options.summary, true);

    const { result } = await fetchPlaygroundPage({
      adapter: mockAdapter,
      path: '/',
      summary: true,
      log: () => {},
      startPlaygroundImpl: async () =>
        mockInstance(async () => ({
          status: 200,
          headers: { 'content-type': ['text/html'] },
          body: Buffer.from('<html><head><title>Test Page</title></head><body><p>Compact content</p></body></html>'),
        })),
    });

    assert.equal(result.title, 'Test Page');
    assert.equal(result.excerpt, 'Compact content');
    assert.equal(result.status, 200);
  });
});
