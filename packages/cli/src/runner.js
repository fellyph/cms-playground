// CLI parser and command dispatcher for @cms-playground/cli.
//
// Usage:
//   cms-playground start          --joomla[=<ver>] [options]
//   cms-playground start          --wp[=<ver>]     [options]
//   cms-playground run-blueprint  --joomla --blueprint=<file|url> [options]
//   cms-playground build-snapshot --joomla --output=./site.zip [--blueprint=<file|url>] [options]
//   cms-playground cli            --joomla [--site=<dir>] -- <joomla.php args...>
//   cms-playground setup agent    [--agent <id>] [--project] [--yes] [--skip-mcp] [--dry-run]
//   cms-playground list

import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { getAdapter, listAdapters, registerAdapter } from '@cms-playground/core/adapter';
import { EXIT_CODES, PlaygroundError, classifyError, toErrorPayload } from '@cms-playground/core/errors';
import { parseMountSpec } from '@cms-playground/core/runtime';
import { buildCliMap, findCommandHelp, renderCommandHelp, renderGlobalHelp } from './map.js';
import { loadProjectConfig } from './project-config.js';
import { createUi } from './ui.js';

const CMS_COMMANDS = new Set(['start', 'run-blueprint', 'build-snapshot', 'publish-static', 'sync', 'cli', 'fetch']);

const BUILTIN_ADAPTER_ALIASES = Object.freeze({
  joomla: 'joomla',
  wp: 'wp',
  wordpress: 'wp',
  drupal: 'drupal',
  typo3: 'typo3',
  kirby: 'kirby',
});

const BUILTIN_ADAPTER_LOADERS = {
  joomla: async () => (await import('@cms-playground/joomla')).joomlaAdapter,
  wp: async () => (await import('@cms-playground/wordpress')).wordpressAdapter,
  drupal: async () => (await import('@cms-playground/drupal')).drupalAdapter,
  typo3: async () => (await import('@cms-playground/typo3')).typo3Adapter,
  kirby: async () => (await import('@cms-playground/kirby')).kirbyAdapter,
};

export async function ensureBuiltinAdapter(name) {
  const canonical = BUILTIN_ADAPTER_ALIASES[String(name ?? '').toLowerCase()] ?? name;
  const existing = getAdapter(canonical);
  if (existing) {
    return existing;
  }
  const loader = BUILTIN_ADAPTER_LOADERS[canonical];
  if (!loader) {
    return null;
  }
  const adapter = await loader();
  if (!getAdapter(adapter.name)) {
    registerAdapter(adapter);
  }
  return getAdapter(adapter.name);
}

export async function ensureAllBuiltinAdapters() {
  const names = Object.keys(BUILTIN_ADAPTER_LOADERS);
  const loaded = await Promise.all(
    names.map(async (name) => getAdapter(name) ?? (await BUILTIN_ADAPTER_LOADERS[name]())),
  );
  for (const adapter of loaded) {
    if (adapter && !getAdapter(adapter.name)) {
      registerAdapter(adapter);
    }
  }
}

const VERBOSITY_LEVELS = ['quiet', 'normal', 'debug'];
const SYNC_DIRECTIONS = ['push', 'pull', 'status'];
const PUBLISH_ACCESS_LEVELS = ['private', 'team', 'public'];

export const HELP_TEXT = renderGlobalHelp(buildCliMap());

/**
 * Returns true when running in agent mode (CMS_PLAYGROUND_AGENT=1 or CI=1).
 */
export function isAgentMode(env = process.env) {
  return env?.CMS_PLAYGROUND_AGENT === '1' || env?.CI === '1';
}

/**
 * Lightweight check for JSON output mode that works even when full argument parsing fails.
 */
export function wantsJsonOutput(argv = [], env = process.env) {
  const dashDash = argv.indexOf('--');
  const mainArgs = dashDash === -1 ? argv : argv.slice(0, dashDash);

  // `mcp` speaks JSON-RPC 2.0 on stdio, not CLI --json receipts.
  if (mainArgs.includes('mcp')) {
    return false;
  }

  if (isAgentMode(env)) {
    return true;
  }

  return mainArgs.includes('--json');
}

/**
 * Pre-scans mainArgs for --cwd=<path> / --cwd <path> before all other options are parsed.
 */
function extractCwdArg(mainArgs, baseCwd) {
  let rawCwd = null;

  for (let i = 0; i < mainArgs.length; i++) {
    const arg = mainArgs[i];

    if (arg === '--cwd') {
      const next = mainArgs[++i];
      if (next === undefined || next === '' || next.startsWith('--')) {
        throw new PlaygroundError('Option --cwd requires a value', {
          code: 'missing_option',
          exitCode: EXIT_CODES.VALIDATION,
          suggestions: ['Pass --cwd=<path> with a directory path.'],
        });
      }
      rawCwd = next;
      continue;
    }

    if (arg.startsWith('--cwd=')) {
      const val = arg.slice('--cwd='.length);
      if (val === '') {
        throw new PlaygroundError('Option --cwd requires a value', {
          code: 'missing_option',
          exitCode: EXIT_CODES.VALIDATION,
          suggestions: ['Pass --cwd=<path> with a directory path.'],
        });
      }
      rawCwd = val;
    }
  }

  return rawCwd ? resolve(baseCwd, rawCwd) : null;
}

/**
 * Parses argv into { command, subcommand, cms, cmsVersion, options, passthrough }.
 * Supports optional-value CMS flags like `--joomla`, `--joomla=6.2`, `--wp`, `--wp=6.7`.
 */
export function parseCliArgs(argv, { env = process.env, cwd = process.cwd() } = {}) {
  const dashDash = argv.indexOf('--');
  const mainArgs = dashDash === -1 ? argv : argv.slice(0, dashDash);
  const passthrough = dashDash === -1 ? [] : argv.slice(dashDash + 1);

  const resolvedCwd = extractCwdArg(mainArgs, cwd);
  const effectiveCwd = resolvedCwd ?? resolve(cwd);
  const agentMode = isAgentMode(env);

  let command = null;
  let subcommand = null;
  let cms = null;
  let cmsVersion = null;
  const options = {
    php: null,
    port: 8790,
    portExplicit: false,
    host: '127.0.0.1',
    hostExplicit: false,
    workers: 1,
    readyFile: null,
    site: null,
    reset: false,
    blueprint: null,
    output: null,
    publishStatic: null,
    login: false,
    open: false,
    baseUrl: null,
    target: 'local',
    targetExplicit: false,
    clean: false,
    failOnError: false,
    maxPages: 500,
    exclude: [],
    remoteMount: null,
    remoteBranch: null,
    syncOnExit: false,
    direction: 'push',
    space: null,
    team: null,
    access: null,
    message: null,
    cwd: resolvedCwd,
    json: agentMode,
    paths: false,
    all: false,
    query: [],
    agentMode,
    noColor: agentMode,
    mountsBeforeInstall: [],
    mounts: [],
    autoMount: null,
    agents: [],
    project: false,
    yes: agentMode,
    skipMcp: false,
    dryRun: false,
    force: false,
    status: false,
    headers: false,
    body: false,
    summary: false,
    method: 'GET',
    requestHeaders: {},
    data: null,
    verifyStatus: null,
    failOnPhpError: false,
    verbosity: 'normal',
    quiet: false,
    help: false,
  };

  for (let i = 0; i < mainArgs.length; i++) {
    const arg = mainArgs[i];

    if (arg === '--cwd') {
      i++;
      continue;
    }

    if (arg.startsWith('--cwd=')) {
      continue;
    }

    if (arg === '--json') {
      options.json = true;
      continue;
    }

    if (arg === '--paths') {
      options.paths = true;
      continue;
    }

    if (arg === '-h' || arg === '--help') {
      options.help = true;
      continue;
    }

    if (arg === '-p' || arg === '--project') {
      options.project = true;
      continue;
    }

    if (arg === '-y' || arg === '--yes') {
      options.yes = true;
      continue;
    }

    if (arg === '--skip-mcp') {
      options.skipMcp = true;
      continue;
    }

    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }

    if (arg === '--force') {
      options.force = true;
      continue;
    }

    if (arg === '--clean') {
      options.clean = true;
      continue;
    }

    if (arg === '--fail-on-error') {
      options.failOnError = true;
      continue;
    }

    if (arg === '--status') {
      options.status = true;
      continue;
    }

    if (arg === '--headers') {
      options.headers = true;
      continue;
    }

    if (arg === '--body') {
      options.body = true;
      continue;
    }

    if (arg === '--summary') {
      options.summary = true;
      continue;
    }

    if (arg === '--fail-on-php-error') {
      options.failOnPhpError = true;
      continue;
    }

    if (arg === '--reset') {
      options.reset = true;
      continue;
    }

    if (arg === '--login') {
      options.login = true;
      continue;
    }

    if (arg === '--open') {
      options.open = true;
      continue;
    }

    if (arg === '--sync-on-exit') {
      options.syncOnExit = true;
      continue;
    }

    if (arg === '--quiet') {
      options.quiet = true;
      options.verbosity = 'quiet';
      continue;
    }

    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const inlineValue = eq === -1 ? null : arg.slice(eq + 1);

      if (key === 'auto-mount') {
        options.autoMount = inlineValue || true;
        continue;
      }

      if (key === 'publish-static') {
        options.publishStatic = inlineValue || true;
        continue;
      }

      // Check if flag matches a built-in or registered CMS adapter (--joomla, --wp, --wordpress, ...).
      const matchedCmsName = BUILTIN_ADAPTER_ALIASES[key.toLowerCase()] ?? getAdapter(key)?.name ?? null;

      if (matchedCmsName) {
        if (cms && cms !== matchedCmsName) {
          throw new PlaygroundError(
            `Multiple CMS flags specified (--${cms} and --${matchedCmsName}). Choose one.`,
            {
              code: 'multiple_cms',
              exitCode: EXIT_CODES.VALIDATION,
              suggestions: [`Specify either --${cms} or --${matchedCmsName}, not both.`],
            }
          );
        }

        cms = matchedCmsName;
        cmsVersion = inlineValue || null;
        continue;
      }

      const nextValue = () => {
        if (inlineValue !== null) {
          if (inlineValue === '') {
            throw new PlaygroundError(`Option --${key} requires a value`, {
              code: 'missing_option',
              exitCode: EXIT_CODES.VALIDATION,
            });
          }

          return inlineValue;
        }

        const next = mainArgs[++i];

        if (next === undefined || next === '' || next.startsWith('--')) {
          throw new PlaygroundError(`Option --${key} requires a value`, {
            code: 'missing_option',
            exitCode: EXIT_CODES.VALIDATION,
          });
        }

        return next;
      };

      switch (key) {
        case 'php':
          options.php = nextValue();
          break;
        case 'port':
          options.port = Number(nextValue());
          options.portExplicit = true;
          if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
            throw new PlaygroundError(`Invalid port: ${options.port}`, {
              code: 'invalid_port',
              exitCode: EXIT_CODES.VALIDATION,
              suggestions: ['Specify an integer port between 0 and 65535 (use 0 for an ephemeral port).'],
            });
          }
          break;
        case 'host':
          options.host = nextValue();
          options.hostExplicit = true;
          break;
        case 'workers': {
          const rawWorkers = nextValue();
          if (String(rawWorkers).trim().toLowerCase() === 'auto') {
            options.workers = 'auto';
          } else {
            const parsedWorkers = Number(rawWorkers);
            if (!Number.isInteger(parsedWorkers) || parsedWorkers < 1 || parsedWorkers > 32) {
              throw new PlaygroundError(
                `Invalid --workers value "${rawWorkers}". Expected an integer between 1 and 32, or "auto".`,
                {
                  code: 'invalid_option',
                  exitCode: EXIT_CODES.VALIDATION,
                  suggestions: ['Pass --workers=4, --workers=auto, or omit --workers for the default single worker.'],
                }
              );
            }
            options.workers = parsedWorkers;
          }
          break;
        }
        case 'ready-file':
          options.readyFile = nextValue();
          break;
        case 'site':
          options.site = nextValue();
          break;
        case 'blueprint':
          options.blueprint = nextValue();
          break;
        case 'output':
          options.output = nextValue();
          break;
        case 'base-url':
          options.baseUrl = nextValue();
          break;
        case 'target':
          options.target = nextValue();
          options.targetExplicit = true;
          break;
        case 'remote-mount':
        case 'remote':
          options.remoteMount = nextValue();
          break;
        case 'remote-branch':
          options.remoteBranch = nextValue();
          break;
        case 'direction': {
          const direction = nextValue().trim().toLowerCase();
          if (!SYNC_DIRECTIONS.includes(direction)) {
            throw new PlaygroundError(
              `Invalid --direction value "${direction}". Expected one of: ${SYNC_DIRECTIONS.join(', ')}`,
              {
                code: 'invalid_option',
                exitCode: EXIT_CODES.VALIDATION,
                suggestions: [`Use one of: ${SYNC_DIRECTIONS.join(', ')}`],
              }
            );
          }
          options.direction = direction;
          break;
        }
        case 'space':
          options.space = nextValue();
          break;
        case 'team':
          options.team = nextValue();
          break;
        case 'access': {
          const access = nextValue().trim().toLowerCase();
          if (!PUBLISH_ACCESS_LEVELS.includes(access)) {
            throw new PlaygroundError(
              `Invalid --access value "${access}". Expected one of: ${PUBLISH_ACCESS_LEVELS.join(', ')}`,
              {
                code: 'invalid_option',
                exitCode: EXIT_CODES.VALIDATION,
                suggestions: [`Use one of: ${PUBLISH_ACCESS_LEVELS.join(', ')}`],
              }
            );
          }
          options.access = access;
          break;
        }
        case 'message':
          options.message = nextValue();
          break;
        case 'max-pages': {
          const parsedMax = Number(nextValue());
          if (!Number.isInteger(parsedMax) || parsedMax < 1) {
            throw new PlaygroundError(`Invalid --max-pages value: ${parsedMax}. Expected a positive integer.`, {
              code: 'invalid_option',
              exitCode: EXIT_CODES.VALIDATION,
              suggestions: ['Pass a positive integer, e.g. --max-pages=200.'],
            });
          }
          options.maxPages = parsedMax;
          break;
        }
        case 'exclude':
          options.exclude.push(nextValue());
          break;
        case 'mount':
          options.mounts.push(parseMountSpec(nextValue(), effectiveCwd));
          break;
        case 'mount-before-install':
          options.mountsBeforeInstall.push(parseMountSpec(nextValue(), effectiveCwd));
          break;
        case 'agent':
          options.agents.push(nextValue());
          break;
        case 'method': {
          const verb = nextValue().trim().toUpperCase();
          if (!/^[A-Z]+$/.test(verb)) {
            throw new PlaygroundError(`Invalid HTTP method: ${verb}`, {
              code: 'invalid_option',
              exitCode: EXIT_CODES.VALIDATION,
              suggestions: ['Pass a valid HTTP method such as GET, POST, PUT, PATCH, DELETE, or HEAD.'],
            });
          }
          options.method = verb;
          break;
        }
        case 'header': {
          const rawHeader = nextValue();
          const colonIdx = rawHeader.indexOf(':');
          const headerName = colonIdx === -1 ? '' : rawHeader.slice(0, colonIdx).trim();
          const headerVal = colonIdx === -1 ? '' : rawHeader.slice(colonIdx + 1).trim();
          if (colonIdx === -1 || !headerName) {
            throw new PlaygroundError(`Invalid --header value "${rawHeader}". Expected "Name: Value".`, {
              code: 'invalid_option',
              exitCode: EXIT_CODES.VALIDATION,
              suggestions: ['Pass --header="Accept: application/json".'],
            });
          }
          options.requestHeaders[headerName.toLowerCase()] = headerVal;
          break;
        }
        case 'data':
          options.data = nextValue();
          break;
        case 'verify-status': {
          const code = Number(nextValue());
          if (!Number.isInteger(code) || code < 100 || code > 599) {
            throw new PlaygroundError(`Invalid HTTP status code: ${code}`, {
              code: 'invalid_option',
              exitCode: EXIT_CODES.VALIDATION,
              suggestions: ['Pass an HTTP status code between 100 and 599 (e.g. --verify-status=200).'],
            });
          }
          options.verifyStatus = code;
          break;
        }
        case 'all':
          options.all = true;
          break;
        case 'verbosity': {
          const level = nextValue().toLowerCase();
          if (!VERBOSITY_LEVELS.includes(level)) {
            throw new PlaygroundError(
              `Invalid verbosity "${level}". Expected one of: ${VERBOSITY_LEVELS.join(', ')}`,
              {
                code: 'invalid_verbosity',
                exitCode: EXIT_CODES.VALIDATION,
                suggestions: [`Use one of: ${VERBOSITY_LEVELS.join(', ')}`],
              }
            );
          }
          options.verbosity = level;
          options.quiet = level === 'quiet';
          break;
        }
        default:
          throw new PlaygroundError(`Unknown option: --${key}`, {
            code: 'invalid_option',
            exitCode: EXIT_CODES.VALIDATION,
            recovery: 'cms-playground --help',
            suggestions: ['Run "cms-playground --help" to see supported options.'],
          });
      }

      continue;
    }

    if (!command) {
      command = arg;
    } else if (command === 'docs') {
      options.query.push(arg);
    } else if ((command === 'setup' || command === 'agents' || command === 'cache' || command === 'fetch') && !subcommand) {
      subcommand = arg;
    } else {
      throw new PlaygroundError(`Unexpected argument: ${arg}`, {
        code: 'invalid_option',
        exitCode: EXIT_CODES.VALIDATION,
        recovery: 'cms-playground --help',
      });
    }
  }

  return { command, subcommand, cms, cmsVersion, options, passthrough };
}

function resolveMaybeUrl(value, baseDir) {
  if (!value) {
    return null;
  }

  if (/^https?:\/\//i.test(value)) {
    return value;
  }

  return resolve(baseDir, value);
}

function resolveAutoMountPath(autoMount, baseDir) {
  if (!autoMount) {
    return null;
  }

  if (autoMount === true) {
    return baseDir;
  }

  return resolve(baseDir, autoMount);
}

function emitJson(data) {
  console.log(JSON.stringify({ data }));
}

/**
 * Main CLI entrypoint.
 */
export async function run(argv = process.argv.slice(2), { env = process.env, cwd = process.cwd() } = {}) {
  const { command, subcommand, cms, cmsVersion, options, passthrough } = parseCliArgs(argv, {
    env,
    cwd,
  });

  if (options.noColor) {
    process.env.NO_COLOR = '1';
  }

  if (options.cwd) {
    if (!existsSync(options.cwd) || !statSync(options.cwd).isDirectory()) {
      throw new PlaygroundError(`Working directory does not exist: ${options.cwd}`, {
        code: 'cwd_not_found',
        exitCode: EXIT_CODES.NOT_FOUND,
        suggestions: ['Verify the directory passed to --cwd=<path>.'],
      });
    }
  }

  const baseDir = options.cwd ?? resolve(cwd);
  const effectiveQuiet = options.quiet || options.json;
  const ui = createUi({
    env,
    stream: process.stdout,
    noColor: options.noColor,
    agentMode: options.agentMode,
    quiet: effectiveQuiet,
    verbosity: options.verbosity,
  });
  const createStderrUi = () =>
    createUi({
      env,
      stream: process.stderr,
      noColor: options.noColor,
      agentMode: options.agentMode,
      quiet: effectiveQuiet,
      verbosity: options.verbosity,
    });

  if (options.help || !command) {
    const cliMap = buildCliMap();
    const cmdDef = options.help && command ? findCommandHelp(cliMap, command, subcommand) : null;

    if (cmdDef) {
      const commandHelp = renderCommandHelp(cmdDef);
      if (options.json) {
        emitJson({
          command: cmdDef.id,
          usage: cmdDef.usage,
          description: cmdDef.description,
          flags: cmdDef.flags,
          help: commandHelp,
        });
      } else {
        console.log(commandHelp);
      }
      return EXIT_CODES.OK;
    }

    if (options.json) {
      emitJson({
        help: HELP_TEXT,
        commands: cliMap.commands.map((c) => c.id),
      });
    } else {
      console.log(HELP_TEXT);
    }

    return EXIT_CODES.OK;
  }

  if (command === 'docs') {
    await ensureAllBuiltinAdapters();
    const { formatDocsText, loadDocsCatalog, queryDocs } = await import('./docs.js');
    const catalog = loadDocsCatalog();
    const result = queryDocs({ query: options.query, all: options.all }, catalog);

    if (options.json) {
      emitJson(result);
    } else {
      console.log(formatDocsText(result, catalog));
    }

    return EXIT_CODES.OK;
  }

  if (command === 'map') {
    await ensureAllBuiltinAdapters();
    const { buildCliMap, buildCliPaths } = await import('./map.js');
    const cliMap = buildCliMap();

    if (options.paths) {
      const paths = buildCliPaths(cliMap);
      if (options.json) {
        emitJson({ paths });
      } else {
        console.log(paths.join('\n'));
      }
      return EXIT_CODES.OK;
    }

    if (options.json) {
      emitJson(cliMap);
    } else {
      console.log(JSON.stringify({ data: cliMap }, null, 2));
    }

    return EXIT_CODES.OK;
  }

  if (command === 'list') {
    await ensureAllBuiltinAdapters();
    const adapters = listAdapters();

    if (options.json) {
      emitJson({
        adapters: adapters.map((adapter) => ({
          name: adapter.name,
          aliases: adapter.aliases ?? [],
          label: adapter.label,
          defaultVersion: adapter.defaultVersion ?? null,
          defaultPhp: adapter.defaultPhp ?? null,
          supportedPhp: adapter.supportedPhp ?? [],
          adminPath: adapter.adminPath ?? '/',
          cliEntrypoint: adapter.cliEntrypoint ?? null,
        })),
      });
    } else {
      console.log(ui.renderList(adapters));
    }

    return EXIT_CODES.OK;
  }

  if (command === 'cache') {
    const { clearCache, inspectCache, resolveCacheRoot } = await import('@cms-playground/core/cache');
    const action = subcommand ?? 'ls';

    if (action === 'path') {
      const root = resolveCacheRoot();
      const exists = existsSync(root);

      if (options.json) {
        emitJson({ path: root, exists });
      } else {
        console.log(root);
      }

      return EXIT_CODES.OK;
    }

    if (action === 'ls') {
      const summary = inspectCache({ cms });

      if (options.json) {
        emitJson(summary);
      } else if (!options.quiet) {
        console.log(ui.renderCacheList(summary, { cms }));
      }

      return EXIT_CODES.OK;
    }

    if (action === 'clear') {
      const result = clearCache({ cms });

      if (options.json) {
        emitJson(result);
      } else if (!options.quiet) {
        console.log(ui.renderCacheClear(result, { cms }));
      }

      return EXIT_CODES.OK;
    }

    throw new PlaygroundError(
      `Unknown cache subcommand "${action}". Expected one of: path, ls, clear`,
      {
        code: 'unknown_command',
        exitCode: EXIT_CODES.VALIDATION,
        recovery: 'cms-playground cache ls',
        suggestions: ['Use "cms-playground cache path", "cms-playground cache ls", or "cms-playground cache clear".'],
      }
    );
  }

  if (command === 'setup') {
    if (subcommand !== 'agent') {
      throw new PlaygroundError(
        `Unknown setup target "${subcommand ?? ''}". Usage: cms-playground setup agent [options]`,
        {
          code: 'unknown_command',
          exitCode: EXIT_CODES.VALIDATION,
          recovery: 'cms-playground setup agent',
        }
      );
    }

    const { setupAgent } = await import('./setup-agent.js');
    const result = await setupAgent({
      agents: options.agents,
      project: options.project,
      yes: options.yes || options.json,
      skipMcp: options.skipMcp,
      dryRun: options.dryRun,
      force: options.force,
      projectDir: baseDir,
      ...(options.json || options.agentMode ? { isInteractive: false } : {}),
      log: effectiveQuiet ? () => {} : (line) => console.log(line),
    });

    if (result.cancelled) {
      return EXIT_CODES.CANCELLED;
    }

    if (options.json) {
      emitJson(result);
    }

    return EXIT_CODES.OK;
  }

  if (command === 'agents') {
    if (subcommand !== 'init') {
      throw new PlaygroundError(
        `Unknown agents subcommand "${subcommand ?? ''}". Usage: cms-playground agents init [options]`,
        {
          code: 'unknown_command',
          exitCode: EXIT_CODES.VALIDATION,
          recovery: 'cms-playground agents init',
        }
      );
    }

    await ensureAllBuiltinAdapters();
    const { initAgentsFile } = await import('./agents-init.js');
    const result = await initAgentsFile({
      projectDir: baseDir,
      dryRun: options.dryRun,
      log: effectiveQuiet ? () => {} : (line) => console.log(line),
    });

    if (options.json) {
      emitJson(result);
    }

    return EXIT_CODES.OK;
  }

  if (command === 'mcp') {
    await ensureAllBuiltinAdapters();
    const { runMcpServer } = await import('./mcp.js');
    return await runMcpServer({ cwd: baseDir });
  }

  if (command === 'doctor') {
    await ensureAllBuiltinAdapters();
    const { formatDoctorText, runDoctorChecks } = await import('./doctor.js');
    const report = await runDoctorChecks({
      cwd: baseDir,
      port: options.port,
      host: options.host,
      cms,
    });

    if (options.json) {
      emitJson(report);
    } else if (!options.quiet) {
      console.log(formatDoctorText(report));
    }

    return report.ok ? EXIT_CODES.OK : EXIT_CODES.UNKNOWN;
  }

  if (!CMS_COMMANDS.has(command)) {
    throw new PlaygroundError(
      `Unknown command "${command}". Run "cms-playground --help" for usage.`,
      {
        code: 'unknown_command',
        exitCode: EXIT_CODES.VALIDATION,
        recovery: 'cms-playground --help',
      }
    );
  }

  const projectConfig = loadProjectConfig(baseDir);
  const cfg = projectConfig?.config ?? {};
  const cfgDir = projectConfig?.dir ?? baseDir;

  const envCmsRaw = typeof env?.CMS_PLAYGROUND_CMS === 'string' ? env.CMS_PLAYGROUND_CMS.trim() : '';
  const envVersionRaw = typeof env?.CMS_PLAYGROUND_VERSION === 'string' ? env.CMS_PLAYGROUND_VERSION.trim() : '';
  const envPhpRaw = typeof env?.CMS_PLAYGROUND_PHP === 'string' ? env.CMS_PLAYGROUND_PHP.trim() : '';
  const envBlueprintRaw = typeof env?.CMS_PLAYGROUND_BLUEPRINT === 'string' ? env.CMS_PLAYGROUND_BLUEPRINT.trim() : '';

  const normalizeCmsName = (name) =>
    BUILTIN_ADAPTER_ALIASES[String(name ?? '').toLowerCase()] ?? getAdapter(name)?.name ?? null;

  let resolvedCms = cms;
  let resolvedCmsVersion = cmsVersion;

  if (!resolvedCms && envCmsRaw) {
    const matchedEnvCms = normalizeCmsName(envCmsRaw);
    if (!matchedEnvCms) {
      throw new PlaygroundError(`Unknown CMS in CMS_PLAYGROUND_CMS: "${envCmsRaw}"`, {
        code: 'unknown_cms',
        exitCode: EXIT_CODES.VALIDATION,
      });
    }
    resolvedCms = matchedEnvCms;
  }

  if (!resolvedCms && cfg.cms) {
    const matchedCfgCms = normalizeCmsName(cfg.cms);
    if (!matchedCfgCms) {
      throw new PlaygroundError(`Unknown CMS in .cms-playground.json: "${cfg.cms}"`, {
        code: 'invalid_project_config',
        exitCode: EXIT_CODES.VALIDATION,
        pointer: '/cms',
      });
    }
    resolvedCms = matchedCfgCms;
  }

  if (!resolvedCms) {
    await ensureAllBuiltinAdapters();
    const flags = listAdapters().map((a) => `--${a.name}`).join(' or ');
    throw new PlaygroundError(
      `Missing CMS flag. Specify ${flags} (e.g. cms-playground ${command} --joomla)`,
      {
        code: 'missing_cms',
        exitCode: EXIT_CODES.VALIDATION,
        recovery: `cms-playground ${command} --joomla`,
        suggestions: [`Specify one of: ${flags}`],
      }
    );
  }

  if (!resolvedCmsVersion) {
    const envCmsMatches = !envCmsRaw || normalizeCmsName(envCmsRaw) === resolvedCms;
    const cfgCmsMatches = !cfg.cms || normalizeCmsName(cfg.cms) === resolvedCms;
    if (envVersionRaw && envCmsMatches) {
      resolvedCmsVersion = envVersionRaw;
    } else if (cfg.version && cfgCmsMatches) {
      resolvedCmsVersion = cfg.version;
    }
  }

  const effectivePhpOption = options.php ?? (envPhpRaw || cfg.php || null);
  const effectivePortOption = options.portExplicit ? options.port : (cfg.port ?? options.port);
  const effectiveHostOption = options.hostExplicit ? options.host : (cfg.host ?? options.host);

  const resolvedSite = options.site
    ? resolve(baseDir, options.site)
    : (cfg.site ? resolve(cfgDir, cfg.site) : null);

  const resolvedBlueprint = options.blueprint
    ? resolveMaybeUrl(options.blueprint, baseDir)
    : envBlueprintRaw
      ? resolveMaybeUrl(envBlueprintRaw, baseDir)
      : (cfg.blueprint ? resolveMaybeUrl(cfg.blueprint, cfgDir) : null);

  const resolvedOutput = options.output ? resolve(baseDir, options.output) : null;
  const resolvedAutoMount = options.autoMount
    ? resolveAutoMountPath(options.autoMount, baseDir)
    : (cfg.autoMount ? resolveAutoMountPath(cfg.autoMount, cfgDir) : null);
  const effectiveMountsBeforeInstall = [...(cfg.mountsBeforeInstall ?? []), ...options.mountsBeforeInstall];
  const effectiveMounts = [...(cfg.mounts ?? []), ...options.mounts];
  const effectiveRemoteMount = options.remoteMount ?? cfg.remoteMount ?? null;
  const effectiveRemoteBranch = options.remoteBranch ?? cfg.remoteBranch ?? null;
  const effectiveTarget = options.targetExplicit ? options.target : (cfg.publishTarget ?? options.target);
  const effectiveSpace = options.space ?? cfg.publishSpace ?? null;
  const effectiveTeam = options.team ?? cfg.publishTeam ?? null;
  const effectiveAccess = options.access ?? cfg.publishAccess ?? null;

  const adapter = await ensureBuiltinAdapter(resolvedCms);

  if (command === 'start') {
    if (options.dryRun) {
      const effectivePhp = String(effectivePhpOption ?? adapter.defaultPhp ?? '8.4');
      if (adapter.supportedPhp && !adapter.supportedPhp.includes(effectivePhp)) {
        throw new PlaygroundError(
          `${adapter.label} does not support PHP ${effectivePhp}. Supported: ${adapter.supportedPhp.join(', ')}`,
          {
            code: 'invalid_php_version',
            exitCode: EXIT_CODES.VALIDATION,
            suggestions: [`Supported PHP versions for ${adapter.label}: ${adapter.supportedPhp.join(', ')}`],
          }
        );
      }

      let detectedAutoMount = null;
      if (resolvedAutoMount) {
        if (typeof adapter.detectAutoMount !== 'function') {
          throw new PlaygroundError(`${adapter.label} adapter does not support --auto-mount`, {
            code: 'unsupported_operation',
            exitCode: EXIT_CODES.VALIDATION,
          });
        }
        detectedAutoMount = await adapter.detectAutoMount(resolvedAutoMount);
        if (!detectedAutoMount) {
          throw new PlaygroundError(
            `Could not detect a ${adapter.label} extension/plugin/theme in ${resolvedAutoMount}`,
            {
              code: 'auto_mount_not_found',
              exitCode: EXIT_CODES.NOT_FOUND,
              suggestions: ['Pass --cwd=<project-dir> or --auto-mount=<dir> pointing to a valid extension/plugin/theme directory.'],
            }
          );
        }
      }

      let blueprintSummary = null;
      if (resolvedBlueprint) {
        const { loadBlueprint, validateBlueprintSteps } = await import('@cms-playground/core');
        const { blueprint } = await loadBlueprint(resolvedBlueprint);
        validateBlueprintSteps(blueprint, {
          adapterSteps: adapter.blueprintSteps ?? {},
          adapterStepSchemas: adapter.blueprintStepSchemas ?? {},
          source: resolvedBlueprint,
        });
        blueprintSummary = {
          source: resolvedBlueprint,
          valid: true,
          stepsCount: (blueprint.steps ?? []).length,
        };
      }

      const dryRunReceipt = {
        dryRun: true,
        cms: adapter.name,
        version: resolvedCmsVersion ?? adapter.defaultVersion ?? null,
        phpVersion: effectivePhp,
        port: effectivePortOption,
        host: effectiveHostOption,
        autoMount: detectedAutoMount
          ? {
              kind: detectedAutoMount.kind,
              mounts: detectedAutoMount.mounts ?? [],
            }
          : null,
        mountsBeforeInstall: effectiveMountsBeforeInstall,
        mounts: effectiveMounts,
        blueprint: blueprintSummary,
      };

      if (options.json) {
        emitJson(dryRunReceipt);
      } else if (!options.quiet) {
        console.log(`Dry run: ${adapter.label} ${dryRunReceipt.version ?? 'latest'} (PHP ${effectivePhp})`);
        if (dryRunReceipt.autoMount) {
          console.log(`  Auto-mount: ${dryRunReceipt.autoMount.kind}`);
          for (const m of dryRunReceipt.autoMount.mounts) {
            console.log(`  Mount:      ${m.hostPath} -> ${m.vfsPath}`);
          }
        }
        if (blueprintSummary) {
          console.log(`  Blueprint:  ${blueprintSummary.stepsCount} valid step(s)`);
        }
      }

      return EXIT_CODES.OK;
    }

    const { startPlayground } = await import('@cms-playground/core/server');
    const publishStaticConfig = options.publishStatic
      ? {
          outputDir: typeof options.publishStatic === 'string'
            ? resolve(baseDir, options.publishStatic)
            : (resolvedOutput ?? resolve(baseDir, './dist')),
          target: effectiveTarget,
          baseUrl: options.baseUrl,
          clean: options.clean,
          maxPages: options.maxPages,
          exclude: options.exclude,
          space: effectiveSpace,
          team: effectiveTeam,
          access: effectiveAccess,
          branch: effectiveRemoteBranch,
          message: options.message,
          dryRun: options.dryRun,
        }
      : null;

    const bootStarted = performance.now();
    const reporter = ui.createProgressReporter();
    let instance;
    try {
      instance = await startPlayground({
        adapter,
        version: resolvedCmsVersion,
        phpVersion: effectivePhpOption,
        port: effectivePortOption,
        autoPortFallback: !options.portExplicit,
        host: effectiveHostOption,
        site: resolvedSite,
        reset: options.reset,
        mountsBeforeInstall: effectiveMountsBeforeInstall,
        mounts: effectiveMounts,
        autoMount: resolvedAutoMount,
        remoteMount: effectiveRemoteMount,
        remoteBranch: effectiveRemoteBranch,
        syncOnExit: options.syncOnExit,
        blueprintSource: resolvedBlueprint,
        publishStatic: publishStaticConfig,
        autoLogin: options.login,
        workers: options.workers,
        verbosity: options.verbosity,
        quiet: effectiveQuiet,
        log: effectiveQuiet ? () => {} : reporter.log,
      });
    } catch (error) {
      reporter.fail();
      throw error;
    }
    const durationMs = performance.now() - bootStarted;
    reporter.stop();

    const startReceipt = {
      url: instance.url,
      adminUrl: instance.adminUrl,
      port: instance.port,
      host: effectiveHostOption,
      ...(instance.loginUrl ? { loginUrl: instance.loginUrl } : {}),
      ...(instance.publishUrl ? { publishUrl: instance.publishUrl, publishOutputDir: instance.publishOutputDir } : {}),
      ...(instance.syncUrl ? { syncUrl: instance.syncUrl } : {}),
      ...(instance.remoteMount ? { remoteMount: instance.remoteMount } : {}),
      username: instance.username,
      password: instance.password,
      cms: adapter.name,
      version: instance.version,
      phpVersion: instance.phpVersion,
      workers: instance.workers,
      mounts: instance.mounts,
      pid: process.pid,
    };

    const readyFilePath = options.readyFile ? resolve(baseDir, options.readyFile) : null;
    const cleanupReadyFile = () => {
      if (readyFilePath) {
        try {
          rmSync(readyFilePath, { force: true });
        } catch {}
      }
    };
    if (readyFilePath) {
      const readyDir = dirname(readyFilePath);
      mkdirSync(readyDir, { recursive: true });
      const tmpReadyPath = join(readyDir, `.cms-pg-ready-${process.pid}-${Date.now()}.tmp`);
      writeFileSync(tmpReadyPath, `${JSON.stringify(startReceipt, null, 2)}\n`, 'utf8');
      renameSync(tmpReadyPath, readyFilePath);
      process.once('exit', cleanupReadyFile);
    }

    if (options.json) {
      emitJson(startReceipt);
    } else if (!options.quiet) {
      console.log('');
      console.log(
        ui.renderStartBanner({
          adapter,
          instance,
          durationMs,
          siteDir: resolvedSite,
          remoteMount: instance.remoteMount,
          syncUrl: instance.syncUrl,
        })
      );
      reporter.startRequestLogging();
    }

    if (options.open) {
      const { openInBrowser } = await import('./open-browser.js');
      openInBrowser(instance.loginUrl ?? instance.url, {
        env,
        agentMode: options.agentMode,
        json: options.json,
      });
    }

    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      if (!effectiveQuiet) {
        console.log(`\n${ui.palette.dim(`Stopping ${adapter.label} playground...`)}`);
      }
      try {
        await instance.close();
      } catch (error) {
        const failure = classifyError(error);
        process.exitCode = failure.exitCode;
        console.error(options.json ? JSON.stringify(toErrorPayload(failure)) : ui.formatError(failure));
      } finally {
        cleanupReadyFile();
      }
    };

    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);

    return null;
  }

  if (command === 'run-blueprint') {
    if (options.dryRun) {
      if (!resolvedBlueprint) {
        const cmsFlag = adapter?.name ? `--${adapter.name}` : '--joomla';
        throw new PlaygroundError('A --blueprint file or URL is required for run-blueprint', {
          code: 'missing_option',
          exitCode: EXIT_CODES.VALIDATION,
          recovery: `cms-playground run-blueprint ${cmsFlag} --blueprint=./blueprint.json`,
          suggestions: ['Pass --blueprint=<file-or-url> to specify the Blueprint to run.'],
        });
      }

      const { loadBlueprint, validateBlueprintSteps } = await import('@cms-playground/core');
      const { blueprint } = await loadBlueprint(resolvedBlueprint);
      const effectivePhp = String(
        effectivePhpOption ?? blueprint?.preferredVersions?.php ?? adapter.defaultPhp ?? '8.4'
      );
      const effectiveVersion =
        resolvedCmsVersion ?? blueprint?.preferredVersions?.[adapter.name] ?? adapter.defaultVersion ?? null;

      if (adapter.supportedPhp && !adapter.supportedPhp.includes(effectivePhp)) {
        throw new PlaygroundError(
          `${adapter.label} does not support PHP ${effectivePhp}. Supported: ${adapter.supportedPhp.join(', ')}`,
          {
            code: 'invalid_php_version',
            exitCode: EXIT_CODES.VALIDATION,
            recovery: `cms-playground run-blueprint --${adapter.name} --php=${adapter.defaultPhp ?? adapter.supportedPhp[0]} --blueprint=${options.blueprint}`,
            suggestions: [`Supported PHP versions for ${adapter.label}: ${adapter.supportedPhp.join(', ')}`],
          }
        );
      }

      validateBlueprintSteps(blueprint, {
        adapterSteps: adapter.blueprintSteps ?? {},
        adapterStepSchemas: adapter.blueprintStepSchemas ?? {},
        source: resolvedBlueprint,
      });

      const steps = (blueprint.steps ?? []).map((step, index) => ({ index, step: step.step }));

      if (options.json) {
        emitJson({
          cms: adapter.name,
          version: effectiveVersion,
          phpVersion: effectivePhp,
          dryRun: true,
          valid: true,
          blueprint: resolvedBlueprint,
          stepsCount: steps.length,
          steps,
        });
      } else if (!options.quiet) {
        console.log(
          ui.palette.green(
            `Blueprint valid: ${steps.length} step(s) for ${adapter.label} ${effectiveVersion ?? 'latest'} (PHP ${effectivePhp}, dry run).`
          )
        );
      }

      return EXIT_CODES.OK;
    }

    const { runBlueprintHeadless } = await import('@cms-playground/core/server');
    const started = performance.now();
    if (!effectiveQuiet && resolvedBlueprint) {
      console.log(
        ui.renderCmsHeader({
          adapter,
          action: 'Running blueprint',
          version: resolvedCmsVersion ?? adapter.defaultVersion,
          phpVersion: effectivePhpOption ?? adapter.defaultPhp,
        })
      );
    }
    const reporter = ui.createProgressReporter();
    let result;
    try {
      result = await runBlueprintHeadless({
        adapter,
        blueprintSource: resolvedBlueprint,
        version: resolvedCmsVersion,
        phpVersion: effectivePhpOption,
        site: resolvedSite,
        reset: options.reset,
        mountsBeforeInstall: effectiveMountsBeforeInstall,
        mounts: effectiveMounts,
        autoMount: resolvedAutoMount,
        verbosity: options.verbosity,
        quiet: effectiveQuiet,
        log: effectiveQuiet ? () => {} : reporter.log,
      });
    } catch (error) {
      reporter.fail();
      throw error;
    }
    reporter.stop();
    const durationMs = performance.now() - started;

    if (options.json) {
      emitJson({
        cms: adapter.name,
        version: result.version,
        phpVersion: result.phpVersion,
        stepsRun: result.stepsRun,
        mounts: result.mounts,
      });
    } else if (!options.quiet) {
      const summary = `Ran ${result.stepsRun} blueprint step(s) on ${adapter.label} ${result.version} (PHP ${result.phpVersion}).`;
      console.log(`${ui.palette.green(summary)} ${ui.palette.dim(`(${ui.formatDuration(durationMs)})`)}`);
    }

    return EXIT_CODES.OK;
  }

  if (command === 'build-snapshot') {
    const { buildSnapshot } = await import('@cms-playground/core/server');
    const started = performance.now();
    if (!effectiveQuiet && resolvedOutput) {
      console.log(
        ui.renderCmsHeader({
          adapter,
          action: 'Building snapshot',
          version: resolvedCmsVersion ?? adapter.defaultVersion,
          phpVersion: effectivePhpOption ?? adapter.defaultPhp,
        })
      );
    }
    const reporter = ui.createProgressReporter();
    let result;
    try {
      result = await buildSnapshot({
        adapter,
        outputPath: resolvedOutput,
        blueprintSource: resolvedBlueprint,
        version: resolvedCmsVersion,
        phpVersion: effectivePhpOption,
        site: resolvedSite,
        reset: options.reset,
        mountsBeforeInstall: effectiveMountsBeforeInstall,
        mounts: effectiveMounts,
        autoMount: resolvedAutoMount,
        verbosity: options.verbosity,
        quiet: effectiveQuiet,
        log: effectiveQuiet ? () => {} : reporter.log,
      });
    } catch (error) {
      reporter.fail();
      throw error;
    }
    reporter.stop();
    const durationMs = performance.now() - started;

    if (options.json) {
      emitJson({
        cms: adapter.name,
        version: result.version,
        phpVersion: result.phpVersion,
        outputPath: result.outputPath,
        bytes: result.bytes,
        mounts: result.mounts,
      });
    } else if (!options.quiet) {
      const summary = `Snapshot written to ${result.outputPath} (${result.bytes} bytes).`;
      console.log(ui.palette.green(summary));
      console.log(ui.palette.dim(`Size: ${ui.formatBytes(result.bytes)}  Time: ${ui.formatDuration(durationMs)}`));
    }

    return EXIT_CODES.OK;
  }

  if (command === 'publish-static') {
    const { publishStatic } = await import('@cms-playground/core/server');
    const outputDir = resolvedOutput
      ?? (typeof options.publishStatic === 'string'
        ? resolve(baseDir, options.publishStatic)
        : resolve(baseDir, './dist'));

    if (!effectiveQuiet) {
      console.log(
        ui.renderCmsHeader({
          adapter,
          action: 'Publishing static site',
          version: resolvedCmsVersion ?? adapter.defaultVersion,
          phpVersion: effectivePhpOption ?? adapter.defaultPhp,
        })
      );
    }
    const reporter = ui.createProgressReporter();
    let result;
    try {
      result = await publishStatic({
        adapter,
        outputDir,
        target: effectiveTarget,
        baseUrl: options.baseUrl,
        clean: options.clean,
        maxPages: options.maxPages,
        exclude: options.exclude,
        remoteMount: effectiveRemoteMount,
        remoteBranch: effectiveRemoteBranch,
        space: effectiveSpace,
        team: effectiveTeam,
        access: effectiveAccess,
        branch: effectiveRemoteBranch,
        message: options.message,
        dryRun: options.dryRun,
        blueprintSource: resolvedBlueprint,
        version: resolvedCmsVersion,
        phpVersion: effectivePhpOption,
        site: resolvedSite,
        reset: options.reset,
        mountsBeforeInstall: effectiveMountsBeforeInstall,
        mounts: effectiveMounts,
        autoMount: resolvedAutoMount,
        verbosity: options.verbosity,
        quiet: effectiveQuiet,
        log: effectiveQuiet ? () => {} : reporter.log,
      });
    } catch (error) {
      reporter.fail();
      throw error;
    }
    reporter.stop();

    if (options.json) {
      emitJson({
        cms: adapter.name,
        version: result.version,
        phpVersion: result.phpVersion,
        target: result.target,
        outputDir: result.outputDir,
        url: result.url,
        ...(result.versionUrl ? { versionUrl: result.versionUrl } : {}),
        ...(result.versionId ? { versionId: result.versionId } : {}),
        ...(result.spaceId ? { spaceId: result.spaceId } : {}),
        ...(result.dryRun !== undefined ? { dryRun: result.dryRun } : {}),
        pages: result.pages,
        assets: result.assets,
        filesWritten: result.filesWritten,
        filesDeleted: result.filesDeleted,
        bytes: result.bytes,
        durationMs: result.durationMs,
        warnings: result.warnings,
        errors: result.errors,
        mounts: result.mounts,
      });
    } else if (!options.quiet) {
      const dest = result.url ?? result.outputDir ?? result.target;
      const summary =
        `Published ${adapter.label} ${result.version} static site to ${dest} ` +
        `(${result.pages} page(s), ${result.assets} asset(s), ${result.bytes} bytes, ${result.durationMs} ms).`;
      console.log(ui.palette.green(summary));
      if (result.url) {
        console.log(`  ${ui.palette.dim('URL:')}         ${ui.palette.underline(ui.palette.cyan(result.url))}`);
      }
      if (result.versionUrl && result.versionUrl !== result.url) {
        console.log(`  ${ui.palette.dim('Version URL:')} ${ui.palette.underline(ui.palette.cyan(result.versionUrl))}`);
      }
      if (result.warnings?.length > 0) {
        const warnLine = `Warnings: ${result.warnings.length} (see .cms-playground-manifest.json for details).`;
        console.log(ui.palette.yellow(warnLine));
      }
      if (result.errors?.length > 0) {
        const stderrUi = createStderrUi();
        console.error(stderrUi.palette.red(`Crawl errors: ${result.errors.length} broken internal link(s) detected:`));
        for (const err of result.errors.slice(0, 10)) {
          const from = err.referrer ? ` (from ${err.referrer})` : '';
          console.error(stderrUi.palette.red(`  - ${err.path}: ${err.message}${from}`));
        }
      }
    }

    if (options.failOnError && result.errors?.length > 0) {
      return EXIT_CODES.UNKNOWN;
    }

    return EXIT_CODES.OK;
  }

  if (command === 'sync') {
    if (!effectiveRemoteMount) {
      const cmsFlag = adapter?.name ? `--${adapter.name}` : '--joomla';
      throw new PlaygroundError('A --remote-mount=<uri> (or remoteMount in .cms-playground.json) is required for sync', {
        code: 'missing_option',
        exitCode: EXIT_CODES.VALIDATION,
        recovery: `cms-playground sync ${cmsFlag} --remote-mount=<uri>`,
        suggestions: ['Pass --remote-mount=<uri> (or --remote=<uri>) or set "remoteMount" in .cms-playground.json.'],
      });
    }

    const { syncRemoteSite } = await import('@cms-playground/core/server');
    const started = performance.now();
    if (!effectiveQuiet) {
      console.log(
        ui.renderCmsHeader({
          adapter,
          action: `Syncing (${options.direction})`,
          version: resolvedCmsVersion ?? adapter.defaultVersion,
          phpVersion: effectivePhpOption ?? adapter.defaultPhp,
        })
      );
    }
    const reporter = ui.createProgressReporter();
    let result;
    try {
      result = await syncRemoteSite({
        adapter,
        remoteMount: effectiveRemoteMount,
        remoteBranch: effectiveRemoteBranch,
        site: resolvedSite,
        direction: options.direction,
        force: options.force,
        dryRun: options.dryRun,
        message: options.message,
        verbosity: options.verbosity,
        quiet: effectiveQuiet,
        log: effectiveQuiet ? () => {} : reporter.log,
      });
    } catch (error) {
      reporter.fail();
      throw error;
    }
    reporter.stop();
    const durationMs = performance.now() - started;

    if (options.json) {
      emitJson(result);
    } else if (!options.quiet) {
      const dirLabel = result?.direction ?? options.direction;
      const remoteLabel = result.location.formatted;
      const drySuffix = result?.dryRun ?? options.dryRun ? ' (dry run)' : '';
      const summary = `Sync ${dirLabel} completed for ${remoteLabel}${drySuffix}.`;
      console.log(`${ui.palette.green(summary)} ${ui.palette.dim(`(${ui.formatDuration(durationMs)})`)}`);
      if (result?.status) {
        console.log(`  ${ui.palette.dim('Status:')} ${result.status}`);
      }
      if (result?.commitId) {
        console.log(`  ${ui.palette.dim('Commit:')} ${result.commitId}`);
      }
    }

    return EXIT_CODES.OK;
  }

  if (command === 'cli') {
    const { runCmsCli } = await import('@cms-playground/core/server');
    const stderrReporter = createStderrUi().createProgressReporter();
    let cliResult;
    try {
      cliResult = await runCmsCli({
        adapter,
        args: passthrough,
        site: resolvedSite,
        reset: options.reset,
        version: resolvedCmsVersion,
        phpVersion: effectivePhpOption,
        mountsBeforeInstall: effectiveMountsBeforeInstall,
        mounts: effectiveMounts,
        autoMount: resolvedAutoMount,
        blueprintSource: resolvedBlueprint,
        verbosity: options.verbosity,
        quiet: effectiveQuiet,
        log: effectiveQuiet ? () => {} : stderrReporter.log,
      });
    } catch (error) {
      stderrReporter.fail();
      throw error;
    }
    stderrReporter.stop();
    const { exitCode, stdout, stderr, version, phpVersion } = cliResult;

    if (options.json) {
      emitJson({
        cms: adapter.name,
        version,
        phpVersion,
        exitCode,
        stdout,
        stderr,
      });
    } else {
      if (stdout) {
        process.stdout.write(stdout);
      }

      if (stderr) {
        process.stderr.write(stderr);
      }
    }

    return exitCode;
  }

  if (command === 'fetch') {
    const { fetchPlaygroundPage } = await import('./fetch.js');
    const stderrReporter = createStderrUi().createProgressReporter();
    let fetched;
    try {
      fetched = await fetchPlaygroundPage({
        adapter,
        path: subcommand ?? '/',
        method: options.method,
        requestHeaders: options.requestHeaders,
        requestBody: options.data,
        version: resolvedCmsVersion,
        phpVersion: effectivePhpOption,
        site: resolvedSite,
        reset: options.reset,
        mountsBeforeInstall: effectiveMountsBeforeInstall,
        mounts: effectiveMounts,
        autoMount: resolvedAutoMount,
        blueprintSource: resolvedBlueprint,
        verbosity: options.verbosity,
        quiet: effectiveQuiet,
        showStatus: options.status,
        showHeaders: options.headers,
        showBody: options.body,
        summary: options.summary,
        outputPath: resolvedOutput,
        verifyStatus: options.verifyStatus,
        failOnPhpError: options.failOnPhpError,
        log: effectiveQuiet ? () => {} : stderrReporter.log,
      });
    } catch (error) {
      stderrReporter.fail();
      throw error;
    }
    stderrReporter.stop();
    const { result, bodyText } = fetched;

    if (options.json) {
      emitJson(result);
    } else if (!options.quiet) {
      const statusOnly = options.status && !options.headers && !options.body && !options.summary && !result.output;
      if (statusOnly) {
        console.log(`HTTP ${result.status}${result.statusText ? ` ${result.statusText}` : ''}`);
      } else if (options.body && !options.status && !options.headers && !options.summary && !result.output) {
        console.log(bodyText);
        if (result.phpErrors.length > 0) {
          console.error(`PHP errors detected (${result.phpErrors.length}): ${result.phpErrors[0]}`);
        }
      } else {
        console.log(`HTTP ${result.status}${result.statusText ? ` ${result.statusText}` : ''}`);
        if (options.headers && result.headers) {
          for (const [name, value] of Object.entries(result.headers)) {
            console.log(`${name}: ${value}`);
          }
        }
        if (options.summary) {
          console.log(`Title: ${result.title ?? '(none)'}`);
          if (result.excerpt) {
            console.log(`Excerpt: ${result.excerpt}`);
          }
        }
        if (options.body) {
          console.log('');
          console.log(bodyText);
        }
        if (result.output) {
          console.log(`Fetched ${result.path} -> ${result.output} (${result.bytes} bytes).`);
        }
        if (result.phpErrors.length > 0) {
          console.error(`PHP errors detected (${result.phpErrors.length}): ${result.phpErrors[0]}`);
        }
      }
    }

    return EXIT_CODES.OK;
  }

  throw new PlaygroundError(
    `Unknown command "${command}". Run "cms-playground --help" for usage.`,
    {
      code: 'unknown_command',
      exitCode: EXIT_CODES.VALIDATION,
      recovery: 'cms-playground --help',
    }
  );
}
