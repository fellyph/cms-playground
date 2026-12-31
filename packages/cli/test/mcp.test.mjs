import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  EXIT_CODES,
  PlaygroundError,
  getAdapter,
  listAdapters,
  registerAdapter,
  runBlueprintHeadless,
  runCmsCli,
  startPlayground,
  unregisterAdapter,
} from '@cms-playground/core';
import { MCP_TOOLS, createMcpServer } from '../src/mcp.js';
import { wantsJsonOutput } from '../src/cli.js';

function createMockDeps() {
  const closedIds = [];
  let portCounter = 9100;

  const mockAdapter = {
    name: 'joomla',
    aliases: ['joomla'],
    label: 'Joomla',
    defaultVersion: '5.4',
    defaultPhp: '8.4',
    supportedPhp: ['8.3', '8.4'],
    adminPath: '/administrator/',
    cliEntrypoint: 'cli/joomla.php',
  };

  return {
    closedIds,
    deps: {
      getAdapterImpl: (name) => (name === 'joomla' ? mockAdapter : null),
      listAdaptersImpl: () => [mockAdapter],
      startPlaygroundImpl: async ({ adapter, version, phpVersion, log }) => {
        const port = portCounter++;
        const url = `http://127.0.0.1:${port}`;
        log?.(`Booting ${adapter.label} on ${url}`);
        log?.('GET / 200 12 ms');
        return {
          url,
          port,
          adminUrl: `${url}/administrator/`,
          username: 'admin',
          password: 'secret',
          version: version ?? adapter.defaultVersion,
          phpVersion: phpVersion ?? adapter.defaultPhp,
          mounts: [],
          runCli: async (args) => ({ exitCode: 0, stdout: JSON.stringify({ args, from: url }), stderr: '' }),
          close: async () => {
            closedIds.push(url);
          },
        };
      },
      runBlueprintHeadlessImpl: async ({ adapter, version, phpVersion, log }) => {
        log?.('Running blueprint step 1/2');
        return {
          version: version ?? adapter.defaultVersion,
          phpVersion: phpVersion ?? adapter.defaultPhp,
          stepsRun: 2,
        };
      },
      runCmsCliImpl: async ({ args, log }) => {
        log?.(`Executing cli with ${args.join(' ')}`);
        return {
          exitCode: 0,
          stdout: JSON.stringify({ args }),
          stderr: '',
        };
      },
      fetchImpl: async (url) => ({
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'text/html' }),
        arrayBuffer: async () =>
          Buffer.from(
            url.endsWith('/broken')
              ? '<html>Fatal error: Undefined function foo() in /var/www/html/index.php on line 4</html>'
              : '<html><body>Hello Playground</body></html>'
          ),
      }),
    },
  };
}

describe('@cms-playground/cli MCP server', () => {
  it('exempts `mcp` from automatic CLI --json mode even under CMS_PLAYGROUND_AGENT=1', () => {
    assert.equal(wantsJsonOutput(['mcp'], { CMS_PLAYGROUND_AGENT: '1' }), false);
    assert.equal(wantsJsonOutput(['mcp'], { CI: '1' }), false);
  });

  it('handles initialize, notifications, ping, and tools/list with JSON Schemas', async () => {
    const { deps } = createMockDeps();
    const server = createMcpServer(deps);

    const init = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });

    assert.equal(init.jsonrpc, '2.0');
    assert.equal(init.id, 1);
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'cms-playground');
    assert.ok(init.result.capabilities.tools);

    // Notification must return null (no response frame).
    const notif = await server.handleMessage({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    assert.equal(notif, null);

    const ping = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
    assert.deepEqual(ping.result, {});

    const listed = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const names = listed.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      'list_adapters',
      'start_playground',
      'stop_playground',
      'list_playgrounds',
      'query_docs',
      'publish_static',
      'run_blueprint',
      'run_cms_cli',
      'fetch_page',
      'read_php_logs',
    ]);
    for (const tool of listed.result.tools) {
      assert.equal(tool.inputSchema.type, 'object');
      assert.ok(typeof tool.description === 'string' && tool.description.length > 0);
    }
    assert.equal(listed.result.tools.length, MCP_TOOLS.length);
  });

  it('advertises Laravel with Artisan and no admin path through list_adapters', async () => {
    const server = createMcpServer();
    const response = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_adapters', arguments: {} },
    });
    const { adapters } = JSON.parse(response.result.content[0].text);
    const laravel = adapters.find((adapter) => adapter.name === 'laravel');
    assert.equal(laravel.cliEntrypoint, 'artisan');
    assert.equal(laravel.adminPath, null);
  });

  it('supports start_playground, fetch_page, read_php_logs, run_cms_cli, run_blueprint, and stop_playground', async () => {
    const { deps, closedIds } = createMockDeps();
    const server = createMcpServer(deps);

    const call = async (id, name, args = {}) => {
      const res = await server.handleMessage({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      assert.equal(res.result.isError, false, res.result.content[0].text);
      return JSON.parse(res.result.content[0].text);
    };

    const adapters = await call(1, 'list_adapters');
    assert.equal(adapters.adapters.length, 1);
    assert.equal(adapters.adapters[0].name, 'joomla');

    const started = await call(2, 'start_playground', { cms: 'joomla', php: '8.4' });
    assert.equal(started.id, 'pg_1');
    assert.equal(started.cms, 'joomla');
    assert.match(started.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    const fetched = await call(3, 'fetch_page', { id: 'pg_1', path: '/broken' });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.phpErrors.length, 1);
    assert.match(fetched.phpErrors[0], /Fatal error: Undefined function foo/);

    const logs = await call(4, 'read_php_logs', { id: 'pg_1', tail: 10 });
    assert.equal(logs.id, 'pg_1');
    assert.equal(logs.lines.length, 2);
    assert.match(logs.lines[0], /Booting Joomla/);

    const cliOut = await call(5, 'run_cms_cli', { id: 'pg_1', args: ['user:list'] });
    assert.equal(cliOut.exitCode, 0);
    assert.deepEqual(JSON.parse(cliOut.stdout), { args: ['user:list'], from: started.url });

    const ephemeralCli = await call(51, 'run_cms_cli', { cms: 'joomla', args: ['user:list'] });
    assert.deepEqual(JSON.parse(ephemeralCli.stdout), { args: ['user:list'] });
    assert.match(ephemeralCli.logs[0], /Executing cli with user:list/);

    const bpOut = await call(6, 'run_blueprint', { cms: 'joomla', blueprint: './bp.json' });
    assert.equal(bpOut.stepsRun, 2);

    // Ephemeral fetch_page should boot and immediately close its temporary instance.
    const eph = await call(7, 'fetch_page', { cms: 'joomla', path: '/' });
    assert.equal(eph.status, 200);
    assert.equal(eph.phpErrors.length, 0);
    assert.equal(closedIds.length, 1);

    const stopped = await call(8, 'stop_playground', { id: 'pg_1' });
    assert.deepEqual(stopped.stopped, ['pg_1']);
    assert.equal(closedIds.length, 2);
    assert.deepEqual(server.listManagedInstances(), []);
  });

  it('returns proper JSON-RPC errors and isError tool responses on failures', async () => {
    const { deps } = createMockDeps();
    const server = createMcpServer(deps);

    const unknownMethod = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'nope/method' });
    assert.equal(unknownMethod.error.code, -32601);

    const unknownTool = await server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'nonexistent_tool', arguments: {} },
    });
    assert.equal(unknownTool.error.code, -32602);

    const badCms = await server.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'start_playground', arguments: { cms: 'unknowncms' } },
    });
    assert.equal(badCms.result.isError, true);
    assert.match(badCms.result.content[0].text, /Unknown CMS adapter/);
  });

  it('speaks newline-delimited JSON-RPC over stdio and cleans up all instances on client disconnect', async () => {
    const { deps, closedIds } = createMockDeps();
    const server = createMcpServer(deps);

    const input = new PassThrough();
    const output = new PassThrough();
    const outChunks = [];
    output.on('data', (chunk) => outChunks.push(chunk.toString('utf8')));

    const serving = server.serveStdio({ input, output, registerSignals: false });

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    input.write('not-valid-json\n');
    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'start_playground', arguments: { cms: 'joomla' } },
      })}\n`
    );
    // Disconnect client without calling stop_playground.
    input.end();

    await serving;

    const frames = outChunks
      .join('')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));

    assert.equal(frames.length, 3);
    assert.equal(frames[0].id, 1);
    assert.equal(frames[1].error.code, -32700);
    assert.equal(frames[2].id, 2);
    assert.equal(frames[2].result.isError, false);

    // Managed instance must have been cleaned up automatically when stdin ended.
    assert.equal(closedIds.length, 1);
    assert.deepEqual(server.listManagedInstances(), []);
  });

  it('executes run_cms_cli with instance id against live ephemeral and --site instances', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'cms-pg-mcp-cli-live-'));
    const siteDir = join(workDir, 'site');
    const adapterName = 'mcp-live-cli-test';

    const indexPhp = `<?php
$uri = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
if ($uri === '/write') {
  file_put_contents(__DIR__ . '/state.txt', 'http-written');
  echo 'wrote';
  exit;
}
if ($uri === '/read') {
  echo file_exists(__DIR__ . '/cli.txt') ? file_get_contents(__DIR__ . '/cli.txt') : 'missing';
  exit;
}
echo 'ok';
`;
    const cliPhp = `<?php
$state = file_exists(__DIR__ . '/state.txt') ? file_get_contents(__DIR__ . '/state.txt') : 'none';
file_put_contents(__DIR__ . '/cli.txt', $state . '|' . ($argv[1] ?? ''));
echo 'cli:' . $state . '|' . ($argv[1] ?? '');
`;

    registerAdapter({
      name: adapterName,
      label: 'MCP Live CLI Test',
      defaultPhp: '8.4',
      supportedPhp: ['8.4'],
      defaultVersion: '1.0',
      adminPath: '/admin/',
      cliEntrypoint: 'cli.php',
      async resolveBundle() {
        return { version: '1.0' };
      },
      async configure({ php, documentRoot }) {
        php.writeFile(`${documentRoot}/index.php`, indexPhp);
        php.writeFile(`${documentRoot}/cli.php`, cliPhp);
      },
      getFileNotFoundAction() {
        return { type: 'internal-redirect', uri: '/index.php' };
      },
    });

    const server = createMcpServer({
      getAdapterImpl: getAdapter,
      listAdaptersImpl: listAdapters,
      startPlaygroundImpl: startPlayground,
      runBlueprintHeadlessImpl: runBlueprintHeadless,
      runCmsCliImpl: runCmsCli,
    });

    const callRaw = (id, name, args = {}) =>
      server.handleMessage({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args },
      });

    try {
      // 1. Ephemeral instance (no site) shares state with run_cms_cli({ id })
      const startEph = await callRaw(1, 'start_playground', { cms: adapterName });
      assert.equal(startEph.result.isError, false, startEph.result.content[0].text);
      const ephId = JSON.parse(startEph.result.content[0].text).id;

      const writeRes = await callRaw(2, 'fetch_page', { id: ephId, path: '/write' });
      assert.equal(JSON.parse(writeRes.result.content[0].text).body, 'wrote');

      const ephCliRes = await callRaw(3, 'run_cms_cli', { id: ephId, args: ['sync'] });
      assert.equal(ephCliRes.result.isError, false, ephCliRes.result.content[0].text);
      const ephCli = JSON.parse(ephCliRes.result.content[0].text);
      assert.equal(ephCli.exitCode, 0);
      assert.equal(ephCli.stdout, 'cli:http-written|sync');

      const readRes = await callRaw(4, 'fetch_page', { id: ephId, path: '/read' });
      assert.equal(JSON.parse(readRes.result.content[0].text).body, 'http-written|sync');

      // Mismatched cms override with id must error
      const mismatchRes = await callRaw(5, 'run_cms_cli', { id: ephId, cms: 'joomla', args: ['sync'] });
      assert.equal(mismatchRes.result.isError, true);

      await callRaw(6, 'stop_playground', { id: ephId });

      // 2. Persistent --site instance must not fail with site_locked
      mkdirSync(siteDir, { recursive: true });
      writeFileSync(join(siteDir, 'index.php'), indexPhp);
      writeFileSync(join(siteDir, 'cli.php'), cliPhp);

      const startSite = await callRaw(7, 'start_playground', { cms: adapterName, site: siteDir });
      assert.equal(startSite.result.isError, false, startSite.result.content[0].text);
      const siteId = JSON.parse(startSite.result.content[0].text).id;

      const writeSiteRes = await callRaw(8, 'fetch_page', { id: siteId, path: '/write' });
      assert.equal(JSON.parse(writeSiteRes.result.content[0].text).body, 'wrote');

      const siteCliRes = await callRaw(9, 'run_cms_cli', { id: siteId, args: ['sync'] });
      assert.equal(siteCliRes.result.isError, false, siteCliRes.result.content[0].text);
      const siteCli = JSON.parse(siteCliRes.result.content[0].text);
      assert.equal(siteCli.exitCode, 0);
      assert.equal(siteCli.stdout, 'cli:http-written|sync');

      await callRaw(10, 'stop_playground', { id: siteId });
    } finally {
      await server.closeAll();
      unregisterAdapter(adapterName);
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('preserves PlaygroundError metadata (retryable, recovery, suggestions, pointer) and classifies system errors in tool error responses', async () => {
    const { deps } = createMockDeps();
    let startError = null;

    const server = createMcpServer({
      ...deps,
      startPlaygroundImpl: async (opts) => {
        if (startError) {
          throw startError;
        }
        return deps.startPlaygroundImpl(opts);
      },
      runBlueprintHeadlessImpl: async () => {
        throw new PlaygroundError('Blueprint step 1: unknown step "bogus"', {
          code: 'invalid_blueprint_step',
          exitCode: EXIT_CODES.VALIDATION,
          retryable: false,
          recovery: 'cms-playground docs adapter-steps',
          suggestions: ['Known steps: runPHP, writeFile'],
          pointer: '/steps/0/step',
        });
      },
    });

    const callTool = async (id, name, args) => {
      const res = await server.handleMessage({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      assert.equal(res.result.isError, true);
      return JSON.parse(res.result.content[0].text);
    };

    // 1. Rich PlaygroundError preserves all structured metadata including pointer
    const bpErr = await callTool(1, 'run_blueprint', { cms: 'joomla', blueprint: './bp.json' });
    assert.deepEqual(bpErr, {
      error: 'Blueprint step 1: unknown step "bogus"',
      code: 'invalid_blueprint_step',
      retryable: false,
      recovery: 'cms-playground docs adapter-steps',
      suggestions: ['Known steps: runPHP, writeFile'],
      pointer: '/steps/0/step',
    });

    // 2. Raw EADDRINUSE gets classified with cms recovery command
    startError = Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });
    const portErr = await callTool(2, 'start_playground', { cms: 'joomla' });
    assert.equal(portErr.code, 'port_in_use');
    assert.equal(portErr.retryable, false);
    assert.equal(portErr.recovery, 'cms-playground start --joomla --port=0');
    assert.ok(Array.isArray(portErr.suggestions) && portErr.suggestions.length > 0);
    assert.equal(portErr.pointer, undefined);

    // 3. Raw ECONNREFUSED gets classified as retryable network_error
    startError = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const netErr = await callTool(3, 'start_playground', { cms: 'joomla' });
    assert.equal(netErr.code, 'network_error');
    assert.equal(netErr.retryable, true);
    assert.ok(Array.isArray(netErr.suggestions) && netErr.suggestions.length > 0);

    // 4. MCP validation error for unknown CMS exposes unknown_cms and suggestions
    startError = null;
    const cmsErr = await callTool(4, 'start_playground', { cms: 'unknowncms' });
    assert.equal(cmsErr.code, 'unknown_cms');
    assert.equal(cmsErr.retryable, false);
    assert.ok(Array.isArray(cmsErr.suggestions) && cmsErr.suggestions.length > 0);

    // 5. Plain unclassified Error keeps code: "tool_error" with empty recovery/suggestions
    startError = new Error('unexpected failure');
    const plainErr = await callTool(5, 'start_playground', { cms: 'joomla' });
    assert.deepEqual(plainErr, {
      error: 'unexpected failure',
      code: 'tool_error',
      retryable: false,
      recovery: null,
      suggestions: [],
    });
  });

  it('supports list_playgrounds, query_docs, publish_static, and ephemeral fetch_page mounts', async () => {
    const { deps } = createMockDeps();
    let capturedFetchStart = null;
    let capturedEphemeralPublish = null;
    let instancePublishCalled = false;

    const server = createMcpServer({
      ...deps,
      startPlaygroundImpl: async (opts) => {
        capturedFetchStart = opts;
        const base = await deps.startPlaygroundImpl(opts);
        return {
          ...base,
          publish: async (pubOpts) => {
            instancePublishCalled = true;
            return {
              target: pubOpts.target,
              outputDir: pubOpts.outputDir,
              pages: 2,
              assets: 1,
              filesWritten: 3,
              filesDeleted: 0,
              bytes: 512,
              warnings: [],
              errors: [],
              manifest: { stats: { pages: 2 } },
            };
          },
        };
      },
      publishStaticImpl: async (opts) => {
        capturedEphemeralPublish = opts;
        return {
          target: opts.target,
          outputDir: opts.outputDir,
          pages: 1,
          assets: 0,
          filesWritten: 1,
          filesDeleted: 0,
          bytes: 120,
          warnings: [],
          errors: [],
          manifest: { stats: { pages: 1 } },
        };
      },
    });

    const call = async (id, name, args = {}) => {
      const res = await server.handleMessage({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      assert.equal(res.result.isError, false, res.result.content[0].text);
      return JSON.parse(res.result.content[0].text);
    };

    const emptyList = await call(1, 'list_playgrounds');
    assert.deepEqual(emptyList.instances, []);

    const started = await call(2, 'start_playground', { cms: 'joomla', site: './my-site' });
    const activeList = await call(3, 'list_playgrounds');
    assert.equal(activeList.instances.length, 1);
    assert.equal(activeList.instances[0].id, started.id);
    assert.equal(activeList.instances[0].cms, 'joomla');

    const docs = await call(4, 'query_docs', { includeBlueprintSteps: true });
    assert.equal(docs.mode, 'list');
    assert.ok(Array.isArray(docs.topics) && docs.topics.length > 0);
    assert.ok(Array.isArray(docs.blueprintSteps) && docs.blueprintSteps.length >= 4);

    const instPub = await call(5, 'publish_static', { id: started.id, outputDir: './dist' });
    assert.equal(instancePublishCalled, true);
    assert.equal(instPub.filesWritten, 3);
    assert.equal(instPub.manifest, undefined);

    const ephPub = await call(6, 'publish_static', { cms: 'joomla', outputDir: './out', clean: true });
    assert.equal(capturedEphemeralPublish.clean, true);
    assert.equal(ephPub.filesWritten, 1);

    await call(7, 'fetch_page', {
      cms: 'joomla',
      path: '/',
      mounts: ['./a:/var/www/html/a'],
      mountsBeforeInstall: ['./b:/var/www/html/b'],
    });
    assert.equal(capturedFetchStart.mounts.length, 1);
    assert.equal(capturedFetchStart.mounts[0].vfsPath, '/var/www/html/a');
    assert.equal(capturedFetchStart.mountsBeforeInstall.length, 1);
    assert.equal(capturedFetchStart.mountsBeforeInstall[0].vfsPath, '/var/www/html/b');

    await server.closeAll();
  });

  it('supports format="summary" and includeHeaders in fetch_page while keeping format="full" default', async () => {
    const { deps } = createMockDeps();
    const html = '<html><head><title>Home &amp; Portal</title></head><body><script>ignore()</script><h1>Dashboard</h1><p>Ready to test.</p></body></html>';
    const server = createMcpServer({
      ...deps,
      fetchImpl: async () => ({
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
        arrayBuffer: async () => Buffer.from(html),
      }),
    });

    const call = async (id, name, args = {}) => {
      const res = await server.handleMessage({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      assert.equal(res.result.isError, false, res.result.content[0].text);
      return JSON.parse(res.result.content[0].text);
    };

    const started = await call(1, 'start_playground', { cms: 'joomla' });

    const summary = await call(2, 'fetch_page', { id: started.id, path: '/', format: 'summary' });
    assert.equal(summary.status, 200);
    assert.equal(summary.title, 'Home & Portal');
    assert.equal(summary.excerpt, 'Dashboard Ready to test.');
    assert.equal(summary.body, undefined);
    assert.equal(summary.headers, undefined);
    assert.equal(summary.bytes, Buffer.byteLength(html));
    assert.deepEqual(summary.phpErrors, []);

    const summaryWithHeaders = await call(3, 'fetch_page', {
      id: started.id,
      path: '/',
      format: 'summary',
      includeHeaders: true,
    });
    assert.equal(summaryWithHeaders.headers['content-type'], 'text/html; charset=utf-8');

    const fullDefault = await call(4, 'fetch_page', { id: started.id, path: '/' });
    assert.equal(fullDefault.body, html);
    assert.equal(fullDefault.headers['content-type'], 'text/html; charset=utf-8');

    await server.closeAll();
  });

  it('rejects arguments that do not match the tool schema before running the tool', async () => {
    const calls = [];
    const record = async (options) => calls.push(options);
    const server = createMcpServer({
      getAdapterImpl: () => ({ name: 'joomla', label: 'Joomla' }),
      startPlaygroundImpl: record,
      publishStaticImpl: record,
    });
    const callTool = async (name, args) => {
      const res = await server.handleMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      assert.equal(res.result.isError, true, JSON.stringify(args));
      return JSON.parse(res.result.content[0].text);
    };

    const invalid = [
      ['publish_static', { clean: 'false' }, '/clean', 'expected boolean, got string'],
      ['publish_static', { maxPages: 'abc' }, '/maxPages', 'expected integer, got string'],
      ['publish_static', { maxPages: 1.5 }, '/maxPages', 'expected integer, got number'],
      ['publish_static', { maxPages: 0 }, '/maxPages', 'expected at least 1'],
      ['publish_static', { exclude: '/private' }, '/exclude', 'expected array, got string'],
      ['publish_static', { exclude: ['/a', 1] }, '/exclude/1', 'expected string, got number'],
      ['publish_static', { exclude: [null] }, '/exclude/0', 'expected string, got null'],
      ['publish_static', { outputdir: './site' }, '/outputdir', 'unknown argument'],
      ['start_playground', { port: 70000 }, '/port', 'expected at most 65535'],
      ['start_playground', { verbosity: 'loud' }, '/verbosity', 'expected one of: quiet, normal, debug'],
      ['start_playground', { autoMount: 1 }, '/autoMount', 'expected boolean or string, got number'],
      ['fetch_page', { headers: { accept: 1 } }, '/headers/accept', 'expected string, got number'],
      ['fetch_page', { headers: [] }, '/headers', 'expected object, got array'],
    ];
    for (const [name, args, pointer, reason] of invalid) {
      const error = await callTool(name, { cms: 'joomla', ...args });
      assert.equal(error.code, 'invalid_option');
      assert.equal(error.pointer, pointer);
      assert.ok(error.error.includes(reason), error.error);
    }

    const notAnObject = await callTool('list_adapters', 'joomla');
    assert.equal(notAnObject.pointer, '');
    assert.deepEqual(calls, []);
  });

  it('passes valid arguments through and treats null as an omitted argument', async () => {
    let options;
    const server = createMcpServer({
      cwd: tmpdir(),
      getAdapterImpl: () => ({ name: 'joomla', label: 'Joomla' }),
      publishStaticImpl: async (received) => {
        options = received;
        return { manifest: {} };
      },
    });
    const publish = async (args) => {
      const res = await server.handleMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'publish_static', arguments: { cms: 'joomla', ...args } },
      });
      assert.equal(res.result.isError, false, res.result.content[0].text);
      return options;
    };

    const explicit = await publish({ clean: true, maxPages: 3, exclude: ['/private'], php: '8.4', autoMount: true });
    assert.deepEqual(
      [explicit.clean, explicit.maxPages, explicit.exclude, explicit.phpVersion, explicit.autoMount],
      [true, 3, ['/private'], '8.4', tmpdir()]
    );

    const defaults = await publish({});
    assert.deepEqual([defaults.clean, defaults.maxPages, defaults.exclude], [false, 500, []]);
    assert.deepEqual(
      { ...(await publish({ clean: null, maxPages: null, exclude: null, mounts: null, php: null })), log: null },
      { ...defaults, log: null }
    );
  });

  it('declares tool schemas only with keywords that the server enforces', () => {
    const enforced = new Set([
      'type', 'description', 'properties', 'required', 'additionalProperties',
      'items', 'enum', 'minimum', 'maximum', 'oneOf',
    ]);
    const visit = (schema) => {
      for (const option of schema.oneOf ?? []) {
        assert.deepEqual(Object.keys(option), ['type']);
      }
      for (const keyword of Object.keys(schema)) {
        assert.ok(enforced.has(keyword), `Unsupported schema keyword "${keyword}"`);
      }
      const nested = [...Object.values(schema.properties ?? {}), schema.items, schema.additionalProperties];
      nested.filter((entry) => entry && typeof entry === 'object').forEach(visit);
    };
    MCP_TOOLS.forEach((tool) => visit(tool.inputSchema));
  });

  it('accepts object keys that shadow Object.prototype and still points at unknown ones', async () => {
    const server = createMcpServer({
      startPlaygroundImpl: async () => ({ url: 'http://127.0.0.1:8790', close: async () => {} }),
      fetchImpl: async (_url, { headers }) => new Response(headers.toString),
    });
    const fetchPage = async (args) => {
      const res = await server.handleMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'fetch_page', arguments: { cms: 'joomla', ...args } },
      });
      return JSON.parse(res.result.content[0].text);
    };

    assert.equal((await fetchPage({ headers: { toString: 'abc', valueOf: 'def' } })).body, 'abc');
    assert.equal((await fetchPage({ toString: 'abc' })).pointer, '/toString');
  });

  it('serves instances without runCli or publish from an injected startPlaygroundImpl', async () => {
    let cliOptions;
    const server = createMcpServer({
      cwd: tmpdir(),
      startPlaygroundImpl: async () => ({ version: '5.4', phpVersion: '8.4', url: 'http://127.0.0.1:8790', close: async () => {} }),
      runCmsCliImpl: async (options) => {
        cliOptions = options;
        return { exitCode: 0, stdout: 'done', stderr: null };
      },
    });
    const callTool = async (name, args) => {
      const res = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      return JSON.parse(res.result.content[0].text);
    };

    const { id } = await callTool('start_playground', { cms: 'joomla', site: 'my-site' });
    const cli = await callTool('run_cms_cli', { id, args: ['user:list'] });
    assert.deepEqual([cli.exitCode, cli.stdout, cli.stderr], [0, 'done', '']);
    assert.deepEqual(
      [cliOptions.adapter.name, cliOptions.args, cliOptions.site, cliOptions.version, cliOptions.phpVersion],
      ['joomla', ['user:list'], join(tmpdir(), 'my-site'), '5.4', '8.4']
    );
    assert.equal((await callTool('publish_static', { id })).code, 'unsupported_operation');
  });
});
