// Local stdio MCP (Model Context Protocol) server for @cms-playground/cli.
// Exposes stateful PHP-WASM CMS tools over newline-delimited JSON-RPC 2.0 on stdin/stdout.

import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import {
  EXIT_CODES,
  PlaygroundError,
  classifyError,
  getAdapter,
  listAdapters,
  parseMountSpec,
  publishStatic,
  runBlueprintHeadless,
  runCmsCli,
  startPlayground,
} from '@cms-playground/core';
import { loadDocsCatalog, queryDocs } from './docs.js';
import { extractPhpErrors, summarizeHtmlBody } from './fetch.js';
import { resolveAutoMount, resolveMaybeUrl } from './inputs.js';
import { buildCliMap, describeAdapter } from './map.js';
import { parseToolArguments } from './tool-arguments.js';

const MCP_SERVER_INFO = Object.freeze({
  name: 'cms-playground',
  version: '0.1.0',
});

const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

const MAX_LOG_LINES = 500;
const MAX_FETCH_BODY_BYTES = 64 * 1024;

export const MCP_TOOLS = Object.freeze([
  {
    name: 'list_adapters',
    description: 'List all registered CMS adapters, aliases, and supported PHP versions.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'start_playground',
    description:
      'Start a local PHP-WASM server for a CMS or Laravel app. Returns an instance ID, URL and any available admin credentials.',
    inputSchema: {
      type: 'object',
      properties: {
        cms: {
          type: 'string',
          description: 'CMS adapter name or alias (e.g. joomla, wp, wordpress, drupal, typo3, kirby, laravel).',
        },
        version: { type: 'string', description: 'Optional version (uses the adapter default when omitted).' },
        php: { type: 'string', description: 'Optional PHP version (e.g. 8.3, 8.4).' },
        port: {
          type: 'integer',
          minimum: 0,
          maximum: 65535,
          description: 'Local HTTP port (defaults to 0 for an ephemeral free port).',
        },
        host: { type: 'string', description: 'Bind address (default 127.0.0.1).' },
        site: { type: 'string', description: 'Existing local site directory to mount instead of a fresh bundle.' },
        blueprint: { type: 'string', description: 'Blueprint JSON file path or URL to execute after boot.' },
        autoMount: {
          oneOf: [{ type: 'boolean' }, { type: 'string' }],
          description: 'Auto-detect and mount a local project, extension, plugin or theme (true for cwd or explicit path).',
        },
        mounts: {
          type: 'array',
          items: { type: 'string' },
          description: 'Repeatable host:vfs mount specs applied after CMS configure.',
        },
        mountsBeforeInstall: {
          type: 'array',
          items: { type: 'string' },
          description: 'Repeatable host:vfs mount specs applied before CMS configure.',
        },
        verbosity: {
          type: 'string',
          enum: ['quiet', 'normal', 'debug'],
          description: 'Logging level captured in instance logs (default normal).',
        },
      },
      required: ['cms'],
      additionalProperties: false,
    },
  },
  {
    name: 'stop_playground',
    description: 'Stop a running managed Playground instance (or all instances when all=true).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Instance id returned by start_playground.' },
        all: { type: 'boolean', description: 'Stop all running managed instances.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_playgrounds',
    description: 'List all currently running managed Playground instances, URLs, and site paths.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'query_docs',
    description:
      'Search offline CMS Playground documentation and Blueprint step schemas without booting PHP-WASM.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional topic slug or search query (omit to list all topics).' },
        all: { type: 'boolean', description: 'Return the full offline documentation catalog.' },
        includeBlueprintSteps: {
          type: 'boolean',
          description: 'Include machine-readable core and adapter Blueprint step schemas.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'publish_static',
    description:
      'Crawl and export a static site from a running Playground instance (via id) or an ephemeral CMS instance (via cms).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Running instance id returned by start_playground.' },
        cms: { type: 'string', description: 'CMS adapter name for a headless ephemeral publish when id is omitted.' },
        outputDir: { type: 'string', description: 'Destination directory for static export (default "./dist").' },
        target: { type: 'string', description: 'Static publish target name (default "local").' },
        baseUrl: { type: 'string', description: 'Optional canonical production base URL for link rewriting.' },
        clean: { type: 'boolean', description: 'Remove stale files from the previous publish manifest.' },
        maxPages: { type: 'integer', minimum: 1, description: 'Maximum HTML pages to crawl (default 500).' },
        exclude: { type: 'array', items: { type: 'string' }, description: 'URL prefixes to skip during crawl.' },
        site: { type: 'string', description: 'Local site directory (ephemeral mode).' },
        version: { type: 'string', description: 'CMS version (ephemeral mode).' },
        php: { type: 'string', description: 'PHP version (ephemeral mode).' },
        blueprint: { type: 'string', description: 'Blueprint file path or URL (ephemeral mode).' },
        autoMount: { oneOf: [{ type: 'boolean' }, { type: 'string' }] },
        mounts: { type: 'array', items: { type: 'string' } },
        mountsBeforeInstall: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'run_blueprint',
    description: 'Execute a Blueprint JSON file or URL headlessly in PHP-WASM without starting an HTTP server.',
    inputSchema: {
      type: 'object',
      properties: {
        cms: { type: 'string', description: 'CMS adapter name or alias.' },
        blueprint: { type: 'string', description: 'Blueprint JSON file path or HTTP(S) URL.' },
        version: { type: 'string', description: 'Optional CMS version.' },
        php: { type: 'string', description: 'Optional PHP version.' },
        site: { type: 'string', description: 'Optional local site directory to mount.' },
        autoMount: {
          oneOf: [{ type: 'boolean' }, { type: 'string' }],
          description: 'Auto-detect and mount a local project, extension, plugin or theme.',
        },
        mounts: { type: 'array', items: { type: 'string' } },
        mountsBeforeInstall: { type: 'array', items: { type: 'string' } },
        verbosity: { type: 'string', enum: ['quiet', 'normal', 'debug'] },
      },
      required: ['cms', 'blueprint'],
      additionalProperties: false,
    },
  },
  {
    name: 'run_cms_cli',
    description: 'Run the native CLI (e.g. cli/joomla.php, typo3, artisan) in PHP-WASM and return exitCode, stdout, and stderr.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Optional running instance id (executes directly against the running instance state).',
        },
        cms: { type: 'string', description: 'CMS adapter name or alias (required if id is not provided).' },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Arguments forwarded to the CMS native CLI.',
        },
        site: { type: 'string', description: 'Optional local site directory.' },
        version: { type: 'string', description: 'Optional CMS version.' },
        php: { type: 'string', description: 'Optional PHP version.' },
        blueprint: { type: 'string', description: 'Optional Blueprint file path or URL.' },
        autoMount: { oneOf: [{ type: 'boolean' }, { type: 'string' }] },
        mounts: { type: 'array', items: { type: 'string' } },
        mountsBeforeInstall: { type: 'array', items: { type: 'string' } },
        verbosity: { type: 'string', enum: ['quiet', 'normal', 'debug'] },
      },
      required: ['args'],
      additionalProperties: false,
    },
  },
  {
    name: 'fetch_page',
    description:
      'Request an HTTP path on a running managed Playground instance (via id) or a one-shot ephemeral instance (via cms), returning status, headers, body, and detected PHP errors.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Running instance id returned by start_playground.' },
        cms: { type: 'string', description: 'CMS adapter name for a one-shot ephemeral fetch when id is omitted.' },
        path: { type: 'string', description: 'Request path (default "/").' },
        method: { type: 'string', description: 'HTTP method (default "GET").' },
        headers: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Optional HTTP request headers.',
        },
        body: { type: 'string', description: 'Optional HTTP request body.' },
        site: { type: 'string', description: 'Local site directory (ephemeral mode).' },
        version: { type: 'string', description: 'CMS version (ephemeral mode).' },
        php: { type: 'string', description: 'PHP version (ephemeral mode).' },
        blueprint: { type: 'string', description: 'Blueprint file path or URL (ephemeral mode).' },
        autoMount: { oneOf: [{ type: 'boolean' }, { type: 'string' }] },
        mounts: { type: 'array', items: { type: 'string' }, description: 'Host:VFS mounts applied after configure (ephemeral mode).' },
        mountsBeforeInstall: { type: 'array', items: { type: 'string' }, description: 'Host:VFS mounts applied before configure (ephemeral mode).' },
        format: {
          type: 'string',
          enum: ['full', 'summary'],
          description: 'Response detail: "full" (default, raw body) or "summary" (title and bounded excerpt without raw HTML).',
        },
        includeHeaders: {
          type: 'boolean',
          description: 'Include HTTP response headers (defaults to true in "full" mode, false in "summary" mode).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'read_php_logs',
    description: 'Read recent captured runtime and PHP log lines for a running managed Playground instance.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Instance id returned by start_playground.' },
        tail: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: 'Maximum number of recent log lines to return (default 100).',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
]);

function parseMountList(list = [], baseDir) {
  return list.map((spec) => parseMountSpec(spec, baseDir));
}

function appendLog(buffer, message) {
  const text = String(message ?? '').trimEnd();
  if (!text) {
    return;
  }
  const timestamp = new Date().toISOString();
  for (const line of text.split(/\r?\n/)) {
    buffer.push(`[${timestamp}] ${line}`);
  }
  if (buffer.length > MAX_LOG_LINES) {
    buffer.splice(0, buffer.length - MAX_LOG_LINES);
  }
}

function formatToolError(error, { cms = null } = {}) {
  const classified = classifyError(error, { cms });
  const code =
    classified.code === 'unknown_error' && !(error instanceof PlaygroundError)
      ? 'tool_error'
      : classified.code;

  const payload = {
    error: classified.message,
    code,
    retryable: classified.retryable,
    recovery: classified.recovery,
    suggestions: classified.suggestions,
  };

  if (classified.pointer !== undefined) {
    payload.pointer = classified.pointer;
  }

  return payload;
}

/**
 * Creates a stateful MCP server instance that manages PHP-WASM Playgrounds
 * and speaks JSON-RPC 2.0 over stdio.
 */
export function createMcpServer(deps = {}) {
  const {
    cwd = process.cwd(),
    getAdapterImpl = getAdapter,
    listAdaptersImpl = listAdapters,
    startPlaygroundImpl = startPlayground,
    runBlueprintHeadlessImpl = runBlueprintHeadless,
    runCmsCliImpl = runCmsCli,
    publishStaticImpl = publishStatic,
    loadDocsCatalogImpl = loadDocsCatalog,
    queryDocsImpl = queryDocs,
    buildCliMapImpl = buildCliMap,
    fetchImpl = globalThis.fetch,
  } = deps;

  const baseDir = resolve(cwd);
  const instances = new Map();
  let nextId = 1;

  function requireAdapter(cmsName) {
    if (!cmsName) {
      throw new PlaygroundError('Parameter "cms" is required.', {
        code: 'missing_cms',
        exitCode: EXIT_CODES.VALIDATION,
        suggestions: ['Call list_adapters and pass one of the registered CMS adapter names.'],
      });
    }
    const adapter = getAdapterImpl(cmsName);
    if (!adapter) {
      const available = listAdaptersImpl().map((a) => a.name).join(', ');
      throw new PlaygroundError(`Unknown CMS adapter "${cmsName}". Available: ${available}`, {
        code: 'unknown_cms',
        exitCode: EXIT_CODES.VALIDATION,
        suggestions: [`Call list_adapters or pass one of: ${available}`],
      });
    }
    return adapter;
  }

  function requireInstance(id) {
    if (!id) {
      throw new PlaygroundError('Parameter "id" is required.', {
        code: 'missing_option',
        exitCode: EXIT_CODES.VALIDATION,
        suggestions: ['Pass the instance id returned by start_playground.'],
      });
    }
    const entry = instances.get(id);
    if (!entry) {
      throw new PlaygroundError(`No running Playground instance found with id "${id}".`, {
        code: 'instance_not_found',
        exitCode: EXIT_CODES.NOT_FOUND,
        suggestions: ['Start an instance with start_playground first.'],
      });
    }
    return entry;
  }

  async function closeAll() {
    const entries = Array.from(instances.values());
    instances.clear();
    await Promise.allSettled(
      entries.map(async (entry) => {
        try {
          await entry.instance.close();
        } catch {
          // Best-effort cleanup on shutdown.
        }
      })
    );
    return entries.map((e) => e.id);
  }

  /** Boot options shared by every tool that starts a site from its arguments. */
  function siteOptions(args) {
    return {
      version: args.version ?? null,
      phpVersion: args.php ?? null,
      site: args.site ? resolve(baseDir, args.site) : null,
      mountsBeforeInstall: parseMountList(args.mountsBeforeInstall, baseDir),
      mounts: parseMountList(args.mounts, baseDir),
      autoMount: resolveAutoMount(args.autoMount, baseDir),
      blueprintSource: resolveMaybeUrl(args.blueprint, baseDir),
      verbosity: args.verbosity ?? 'normal',
      quiet: args.verbosity === 'quiet',
    };
  }

  async function callTool(name, args) {
    switch (name) {
      case 'list_adapters': {
        const adapters = listAdaptersImpl().map(describeAdapter);
        return { adapters };
      }

      case 'start_playground': {
        const adapter = requireAdapter(args.cms);
        const logs = [];
        const options = siteOptions(args);

        const instance = await startPlaygroundImpl({
          adapter,
          ...options,
          port: args.port ?? 0,
          host: args.host ?? '127.0.0.1',
          log: (msg) => appendLog(logs, msg),
        });

        const summary = {
          id: `pg_${nextId++}`,
          cms: adapter.name,
          label: adapter.label,
          version: instance.version,
          phpVersion: instance.phpVersion,
          url: instance.url,
          adminUrl: instance.adminUrl,
          username: instance.username,
          password: instance.password,
        };
        instances.set(summary.id, { ...summary, site: options.site, instance, logs });

        return { ...summary, mounts: instance.mounts ?? [] };
      }

      case 'stop_playground': {
        if (args.all) {
          const stopped = await closeAll();
          return { stopped };
        }
        const entry = requireInstance(args.id);
        instances.delete(entry.id);
        await entry.instance.close();
        return { stopped: [entry.id] };
      }

      case 'list_playgrounds': {
        return {
          instances: Array.from(instances.values()).map((entry) => ({
            id: entry.id,
            cms: entry.cms,
            label: entry.label,
            version: entry.version,
            phpVersion: entry.phpVersion,
            url: entry.url,
            adminUrl: entry.adminUrl,
            site: entry.site,
          })),
        };
      }

      case 'query_docs': {
        const catalog = loadDocsCatalogImpl();
        const result = queryDocsImpl(
          {
            query: args.query?.trim() ? [args.query] : [],
            all: args.all ?? false,
          },
          catalog
        );
        if (args.includeBlueprintSteps || args.query === 'adapter-steps') {
          return {
            ...result,
            blueprintSteps: buildCliMapImpl().blueprintSteps,
          };
        }
        return result;
      }

      case 'publish_static': {
        const publishOptions = {
          outputDir: resolve(baseDir, args.outputDir ?? './dist'),
          target: args.target ?? 'local',
          baseUrl: args.baseUrl ?? null,
          clean: args.clean ?? false,
          maxPages: args.maxPages ?? 500,
          exclude: args.exclude ?? [],
        };
        if (args.id) {
          const entry = requireInstance(args.id);
          if (typeof entry.instance.publish !== 'function') {
            throw new PlaygroundError(`Instance "${entry.id}" does not support publish_static.`, {
              code: 'unsupported_operation',
              exitCode: EXIT_CODES.VALIDATION,
            });
          }
          const published = await entry.instance.publish(publishOptions);
          const { manifest: _omitManifest, ...summary } = published;
          return { cms: entry.cms, ...summary };
        }

        if (args.cms) {
          const adapter = requireAdapter(args.cms);
          const published = await publishStaticImpl({
            adapter,
            ...publishOptions,
            ...siteOptions(args),
            verbosity: 'quiet',
            quiet: true,
            log: () => {},
          });
          const { manifest: _omitManifest, ...summary } = published;
          return { cms: adapter.name, ...summary };
        }

        throw new PlaygroundError('Provide either "id" (running instance) or "cms" (ephemeral publish).', {
          code: 'missing_option',
          exitCode: EXIT_CODES.VALIDATION,
          suggestions: ['Pass "id" from start_playground or "cms" for a headless static publish.'],
        });
      }

      case 'run_blueprint': {
        const adapter = requireAdapter(args.cms);
        if (!args.blueprint) {
          throw new PlaygroundError('Parameter "blueprint" is required.', {
            code: 'missing_option',
            exitCode: EXIT_CODES.VALIDATION,
            suggestions: ['Pass a Blueprint JSON file path or HTTP(S) URL in "blueprint".'],
          });
        }
        const logs = [];
        const result = await runBlueprintHeadlessImpl({
          adapter,
          ...siteOptions(args),
          log: (msg) => appendLog(logs, msg),
        });

        return {
          cms: adapter.name,
          label: adapter.label,
          version: result.version,
          phpVersion: result.phpVersion,
          stepsRun: result.stepsRun,
          logs,
        };
      }

      case 'run_cms_cli': {
        if (!args.args) {
          throw new PlaygroundError('Parameter "args" must be an array of strings.', {
            code: 'invalid_option',
            exitCode: EXIT_CODES.VALIDATION,
            suggestions: ['Pass "args" as an array of CLI argument strings, e.g. ["user:list"].'],
          });
        }
        const cliArgs = args.args;
        const logs = [];
        const report = (result) => ({
          exitCode: result.exitCode,
          stdout: result.stdout ?? '',
          stderr: result.stderr ?? '',
          logs,
        });
        const entry = args.id ? requireInstance(args.id) : null;

        if (entry) {
          if (args.cms) {
            const requested = requireAdapter(args.cms);
            if (requested.name !== entry.cms) {
              throw new PlaygroundError(
                `Instance "${entry.id}" runs "${entry.cms}", not "${requested.name}".`,
                {
                  code: 'invalid_option',
                  exitCode: EXIT_CODES.VALIDATION,
                  suggestions: [`Omit "cms" or pass cms: "${entry.cms}" for instance "${entry.id}".`],
                }
              );
            }
          }

          if (typeof entry.instance.runCli === 'function') {
            const result = await entry.instance.runCli(cliArgs);
            const summary = `CLI ${entry.cms} ${cliArgs.join(' ')} (exit ${result.exitCode})`;
            appendLog(logs, summary);
            appendLog(entry.logs, summary);
            return report(result);
          }
        }

        // An instance from an injected startPlaygroundImpl may have no runCli. Boot its site again for the command.
        const options = siteOptions(args);
        return report(
          await runCmsCliImpl({
            adapter: requireAdapter(args.cms ?? entry?.cms),
            args: cliArgs,
            ...options,
            site: options.site ?? entry?.site ?? null,
            version: options.version ?? entry?.version ?? null,
            phpVersion: options.phpVersion ?? entry?.phpVersion ?? null,
            log: (msg) => appendLog(logs, msg),
          })
        );
      }

      case 'fetch_page': {
        const reqPath = args.path?.startsWith('/') ? args.path : `/${args.path ?? ''}`;
        const method = args.method?.toUpperCase() ?? 'GET';

        let targetUrl;
        let ephemeralInstance = null;

        if (args.id) {
          const entry = requireInstance(args.id);
          targetUrl = `${entry.url}${reqPath}`;
        } else if (args.cms) {
          const adapter = requireAdapter(args.cms);
          ephemeralInstance = await startPlaygroundImpl({
            adapter,
            ...siteOptions(args),
            port: 0,
            host: '127.0.0.1',
            verbosity: 'normal',
            quiet: false,
            log: () => {},
          });
          targetUrl = `${ephemeralInstance.url}${reqPath}`;
        } else {
          throw new PlaygroundError('Provide either "id" (running instance) or "cms" (ephemeral fetch).', {
            code: 'missing_option',
            exitCode: EXIT_CODES.VALIDATION,
            suggestions: ['Pass "id" from start_playground or "cms" for a one-shot fetch.'],
          });
        }

        try {
          const res = await fetchImpl(targetUrl, {
            method,
            headers: args.headers,
            body: method === 'GET' || method === 'HEAD' ? undefined : args.body,
          });

          const rawBytes = Buffer.from(await res.arrayBuffer());
          const truncated = rawBytes.length > MAX_FETCH_BODY_BYTES;
          const bodyText = rawBytes.subarray(0, MAX_FETCH_BODY_BYTES).toString('utf8');
          const phpErrors = extractPhpErrors(bodyText);
          const isSummary = args.format === 'summary';
          const includeHeaders = args.includeHeaders ?? !isSummary;
          const response = {
            url: targetUrl,
            path: reqPath,
            method,
            status: res.status,
            statusText: res.statusText,
            ...(includeHeaders ? { headers: Object.fromEntries(res.headers.entries()) } : {}),
            bytes: rawBytes.length,
          };

          if (isSummary) {
            const { title, excerpt } = summarizeHtmlBody(bodyText);
            return { ...response, title, excerpt, phpErrors };
          }

          return { ...response, truncated, body: bodyText, phpErrors };
        } finally {
          if (ephemeralInstance) {
            await ephemeralInstance.close();
          }
        }
      }

      case 'read_php_logs': {
        const entry = requireInstance(args.id);
        const tail = args.tail ?? 100;
        return {
          id: entry.id,
          totalLines: entry.logs.length,
          lines: entry.logs.slice(-tail),
        };
      }

      default:
        return null;
    }
  }

  /**
   * Handles a single parsed JSON-RPC 2.0 request or notification.
   * Returns a JSON-RPC response object, or null for notifications.
   */
  async function handleMessage(message) {
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') {
      return {
        jsonrpc: '2.0',
        id: message?.id ?? null,
        error: { code: -32600, message: 'Invalid Request: expected JSON-RPC 2.0 object.' },
      };
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined;
    const { id, method, params } = message;

    // Notifications (no id) must not produce a response.
    if (!hasId) {
      return null;
    }

    if (typeof method !== 'string') {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request: method must be a string.' },
      };
    }

    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : DEFAULT_PROTOCOL_VERSION;

      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: MCP_SERVER_INFO,
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: MCP_TOOLS,
        },
      };
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments ?? {};
      const tool = MCP_TOOLS.find((t) => t.name === toolName);

      if (!tool) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool "${toolName}".` },
        };
      }

      try {
        const result = await callTool(toolName, parseToolArguments(tool, toolArgs));
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: false,
          },
        };
      } catch (error) {
        const cmsContext = typeof toolArgs?.cms === 'string' ? toolArgs.cms : null;
        const errorPayload = formatToolError(error, { cms: cmsContext });
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(errorPayload, null, 2),
              },
            ],
            isError: true,
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  /**
   * Connects the server to a stdio stream pair and cleans up all managed
   * Playground instances automatically when the input stream closes.
   */
  async function serveStdio({
    input = process.stdin,
    output = process.stdout,
    registerSignals = true,
  } = {}) {
    const rl = createInterface({ input, crlfDelay: Infinity });
    let pending = Promise.resolve();
    let shuttingDown = false;

    const writeResponse = (response) => {
      if (!response || output.writableEnded || output.destroyed) {
        return;
      }
      output.write(`${JSON.stringify(response)}\n`);
    };

    const shutdown = async () => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      rl.close();
      await pending;
      await closeAll();
    };

    const onSignal = () => {
      shutdown().catch(() => {});
    };

    if (registerSignals) {
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);
    }

    try {
      for await (const rawLine of rl) {
        const line = rawLine.trim();
        if (!line) {
          continue;
        }

        pending = pending.then(async () => {
          let parsed;
          try {
            parsed = JSON.parse(line);
          } catch (err) {
            writeResponse({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: `Parse error: ${err.message}` },
            });
            return;
          }

          const response = await handleMessage(parsed);
          writeResponse(response);
        });
      }

      await pending;
    } finally {
      if (registerSignals) {
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
      }
      await closeAll();
    }
  }

  return {
    handleMessage,
    serveStdio,
    closeAll,
    listManagedInstances: () => Array.from(instances.keys()),
  };
}

/**
 * CLI entrypoint for `cms-playground mcp`.
 */
export async function runMcpServer(options = {}) {
  const server = createMcpServer(options);
  await server.serveStdio(options);
  return 0;
}
