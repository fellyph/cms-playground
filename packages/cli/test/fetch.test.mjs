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
      showStatus: true,
      showHeaders: true,
      outputPath: outFile,
      verifyStatus: 200,
      failOnPhpError: true,
      log: () => {},
      startPlaygroundImpl: async () => ({
        url: 'http://127.0.0.1:9999',
        version: '5.4',
        phpVersion: '8.4',
        close: async () => {
          closed = true;
        },
      }),
      fetchImpl: async (url) => {
        assert.equal(url, 'http://127.0.0.1:9999/hello');
        return {
          status: 200,
          statusText: 'OK',
          headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
          arrayBuffer: async () => Buffer.from('<h1>OK</h1>'),
        };
      },
    });

    assert.equal(closed, true);
    assert.equal(result.path, '/hello');
    assert.equal(result.status, 200);
    assert.equal(result.bytes, 11);
    assert.equal(result.output, outFile);
    assert.equal(result.headers['content-type'], 'text/html; charset=utf-8');
    assert.deepEqual(result.phpErrors, []);
    assert.equal(existsSync(outFile), true);
    assert.equal(readFileSync(outFile, 'utf8'), '<h1>OK</h1>');
  });

  it('throws on --verify-status mismatch and --fail-on-php-error while still closing instance', async () => {
    let closeCount = 0;
    const makeStart = () => async () => ({
      url: 'http://127.0.0.1:9999',
      version: '5.4',
      phpVersion: '8.4',
      close: async () => {
        closeCount++;
      },
    });

    await assert.rejects(
      () =>
        fetchPlaygroundPage({
          adapter: mockAdapter,
          path: '/missing',
          verifyStatus: 200,
          log: () => {},
          startPlaygroundImpl: makeStart(),
          fetchImpl: async () => ({
            status: 404,
            statusText: 'Not Found',
            headers: new Headers(),
            arrayBuffer: async () => Buffer.from('Not Found'),
          }),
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
          startPlaygroundImpl: makeStart(),
          fetchImpl: async () => ({
            status: 200,
            statusText: 'OK',
            headers: new Headers(),
            arrayBuffer: async () => Buffer.from('Warning: Division by zero in /index.php on line 3'),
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
    let capturedFetchOpts = null;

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
        return {
          url: 'http://127.0.0.1:9999',
          version: '5.4',
          phpVersion: '8.4',
          close: async () => {},
        };
      },
      fetchImpl: async (url, init) => {
        capturedFetchOpts = { url, ...init };
        return {
          status: 201,
          statusText: 'Created',
          headers: new Headers({ 'content-type': 'application/json' }),
          arrayBuffer: async () => Buffer.from('{"created":true}'),
        };
      },
    });

    assert.equal(capturedStartOpts.reset, true);
    assert.equal(capturedFetchOpts.method, 'POST');
    assert.equal(capturedFetchOpts.headers['x-test'], 'one');
    assert.equal(capturedFetchOpts.body, '{"name":"demo"}');
    assert.equal(result.method, 'POST');
    assert.equal(result.body, '{"created":true}');
    assert.equal(bodyText, '{"created":true}');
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
      startPlaygroundImpl: async () => ({
        url: 'http://127.0.0.1:9999',
        version: '5.4',
        phpVersion: '8.4',
        close: async () => {},
      }),
      fetchImpl: async () => ({
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'text/html' }),
        arrayBuffer: async () => Buffer.from('<html><head><title>Test Page</title></head><body><p>Compact content</p></body></html>'),
      }),
    });

    assert.equal(result.title, 'Test Page');
    assert.equal(result.excerpt, 'Compact content');
    assert.equal(result.status, 200);
  });

  it('follows same-origin redirects in process as GET and stops at an external location', async () => {
    const adapter = {
      ...mockAdapter,
      name: 'test-fetch-dispatch',
      supportedPhp: ['8.4'],
      resolveBundle: () => ({ version: '5.4' }),
      configure({ php, documentRoot }) {
        php.writeFile(
          `${documentRoot}/index.php`,
          `<?php
          file_put_contents(__DIR__ . '/log.txt', $_SERVER['REQUEST_METHOD'] . ' ' . $_SERVER['REQUEST_URI'] . ' ' . file_get_contents('php://input') . "\\n", FILE_APPEND);
          if ($_SERVER['REQUEST_URI'] === '/log') { readfile(__DIR__ . '/log.txt'); return; }
          $next = ['/start' => '/next?step=2', '/next?step=2' => '/log', '/away' => 'https://example.com/'];
          http_response_code(302);
          header('Location: ' . $next[$_SERVER['REQUEST_URI']]);`
        );
      },
      getFileNotFoundAction: () => ({ type: 'internal-redirect', uri: '/index.php' }),
    };
    const fetchPage = (options) => fetchPlaygroundPage({ adapter, quiet: true, log: () => {}, ...options });

    const followed = await fetchPage({ path: '/start', method: 'POST', requestBody: 'a=1' });
    assert.equal(followed.result.status, 200);
    assert.equal(followed.bodyText, 'POST /start a=1\nGET /next?step=2 \nGET /log \n');

    const external = await fetchPage({ path: '/away', showHeaders: true });
    assert.equal(external.result.status, 302);
    assert.equal(external.result.statusText, 'Found');
    assert.equal(external.result.headers.location, 'https://example.com/');
  });

  it('uses the injected transport and returns the display options', async () => {
    const page = await fetchPlaygroundPage({
      adapter: mockAdapter,
      showStatus: true,
      showBody: true,
      log: () => {},
      startPlaygroundImpl: async () => ({
        url: 'http://127.0.0.1:9999',
        dispatch: () => assert.fail('dispatch must not run with an injected transport'),
        close: async () => {},
      }),
      fetchImpl: async () => new Response('provided', { status: 207 }),
    });
    assert.deepEqual(
      [page.result.status, page.bodyText, page.showStatus, page.showHeaders, page.showBody],
      [207, 'provided', true, false, true]
    );
  });
});
