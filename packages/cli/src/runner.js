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

import { existsSync, rmSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { getAdapter, listAdapters, registerAdapter } from '@cms-playground/core/adapter';
import { EXIT_CODES, PlaygroundError, classifyError, toErrorPayload } from '@cms-playground/core/errors';
import { writeFileAtomic } from '@cms-playground/core/remote';
import { parseMountSpec } from '@cms-playground/core/runtime';
import {
  buildCliMap,
  buildCliPaths,
  describeAdapter,
  findCommandHelp,
  renderCommandHelp,
  renderGlobalHelp,
} from './map.js';
import { builtinAliases } from './builtin-adapters.js';
import { resolveAutoMount, resolveMaybeUrl } from './inputs.js';
import { PUBLISH_ACCESS_LEVELS, loadProjectConfig } from './project-config.js';
import { createUi } from './ui.js';

const CMS_COMMANDS = new Set(['start', 'run-blueprint', 'build-snapshot', 'publish-static', 'sync', 'cli', 'fetch']);

const BUILTIN_ADAPTER_LOADERS = {
  joomla: async () => (await import('@cms-playground/joomla')).joomlaAdapter,
  wp: async () => (await import('@cms-playground/wordpress')).wordpressAdapter,
  drupal: async () => (await import('@cms-playground/drupal')).drupalAdapter,
  typo3: async () => (await import('@cms-playground/typo3')).typo3Adapter,
  kirby: async () => (await import('@cms-playground/kirby')).kirbyAdapter,
  laravel: async () => (await import('@cms-playground/laravel')).laravelAdapter,
};

export async function ensureBuiltinAdapter(name) {
  const canonical = builtinAliases[String(name ?? '').toLowerCase()] ?? name;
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

// Flags without a value, and the option each one turns on.
const SWITCH_FLAGS = new Map([
  ['--json', 'json'],
  ['--paths', 'paths'],
  ['-h', 'help'],
  ['--help', 'help'],
  ['-p', 'project'],
  ['--project', 'project'],
  ['-y', 'yes'],
  ['--yes', 'yes'],
  ['--skip-mcp', 'skipMcp'],
  ['--dry-run', 'dryRun'],
  ['--force', 'force'],
  ['--clean', 'clean'],
  ['--fail-on-error', 'failOnError'],
  ['--status', 'status'],
  ['--headers', 'headers'],
  ['--body', 'body'],
  ['--summary', 'summary'],
  ['--fail-on-php-error', 'failOnPhpError'],
  ['--reset', 'reset'],
  ['--login', 'login'],
  ['--open', 'open'],
  ['--sync-on-exit', 'syncOnExit'],
]);

// Flags whose value is stored as given. Flags that need validation are in parseCliArgs.
const STRING_FLAGS = new Map([
  ['php', 'php'],
  ['ready-file', 'readyFile'],
  ['site', 'site'],
  ['blueprint', 'blueprint'],
  ['output', 'output'],
  ['base-url', 'baseUrl'],
  ['remote-mount', 'remoteMount'],
  ['remote', 'remoteMount'],
  ['remote-branch', 'remoteBranch'],
  ['space', 'space'],
  ['team', 'team'],
  ['message', 'message'],
  ['data', 'data'],
]);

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

  // Only the mcp command speaks JSON-RPC. A docs query may also contain "mcp".
  const command = mainArgs.find((arg, index) =>
    !arg.startsWith('-') && mainArgs[index - 1] !== '--cwd'
  );
  if (command === 'mcp') {
    return false;
  }

  if (isAgentMode(env)) {
    return true;
  }

  return mainArgs.includes('--json');
}

function invalidOption(message, suggestion, code = 'invalid_option') {
  return new PlaygroundError(message, {
    code,
    exitCode: EXIT_CODES.VALIDATION,
    suggestions: [suggestion],
  });
}

/**
 * Pre-scans mainArgs for --cwd=<path> / --cwd <path> before all other options are parsed.
 */
function extractCwdArg(mainArgs, baseCwd) {
  let rawCwd = null;

  for (let i = 0; i < mainArgs.length; i++) {
    const arg = mainArgs[i];

    if (arg !== '--cwd' && !arg.startsWith('--cwd=')) {
      continue;
    }

    rawCwd = arg === '--cwd' ? mainArgs[++i] : arg.slice('--cwd='.length);
    if (!rawCwd || (arg === '--cwd' && rawCwd.startsWith('--'))) {
      throw invalidOption(
        'Option --cwd requires a value',
        'Pass --cwd=<path> with a directory path.',
        'missing_option'
      );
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

    if (SWITCH_FLAGS.has(arg)) {
      options[SWITCH_FLAGS.get(arg)] = true;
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
      const matchedCmsName = builtinAliases[key.toLowerCase()] ?? getAdapter(key)?.name ?? null;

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
        const value = inlineValue ?? mainArgs[++i];

        if (!value || (inlineValue === null && value.startsWith('--'))) {
          throw new PlaygroundError(`Option --${key} requires a value`, {
            code: 'missing_option',
            exitCode: EXIT_CODES.VALIDATION,
          });
        }

        return value;
      };

      const nextChoice = (choices) => {
        const value = nextValue().trim().toLowerCase();
        if (!choices.includes(value)) {
          const expected = choices.join(', ');
          throw invalidOption(
            `Invalid --${key} value "${value}". Expected one of: ${expected}`,
            `Use one of: ${expected}`
          );
        }
        return value;
      };

      if (STRING_FLAGS.has(key)) {
        options[STRING_FLAGS.get(key)] = nextValue();
        continue;
      }

      switch (key) {
        case 'port': {
          const rawPort = nextValue();
          options.port = Number(rawPort);
          options.portExplicit = true;
          if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
            throw invalidOption(
              `Invalid port: ${JSON.stringify(rawPort)}`,
              'Specify an integer port between 0 and 65535 (use 0 for an ephemeral port).',
              'invalid_port'
            );
          }
          break;
        }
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
              throw invalidOption(
                `Invalid --workers value "${rawWorkers}". Expected an integer between 1 and 32, or "auto".`,
                'Pass --workers=4, --workers=auto, or omit --workers for the default single worker.'
              );
            }
            options.workers = parsedWorkers;
          }
          break;
        }
        case 'target':
          options.target = nextValue();
          options.targetExplicit = true;
          break;
        case 'direction':
          options.direction = nextChoice(SYNC_DIRECTIONS);
          break;
        case 'access':
          options.access = nextChoice(PUBLISH_ACCESS_LEVELS);
          break;
        case 'max-pages': {
          const parsedMax = Number(nextValue());
          if (!Number.isInteger(parsedMax) || parsedMax < 1) {
            throw invalidOption(
              `Invalid --max-pages value: ${parsedMax}. Expected a positive integer.`,
              'Pass a positive integer, e.g. --max-pages=200.'
            );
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
            throw invalidOption(
              `Invalid HTTP method: ${verb}`,
              'Pass a valid HTTP method such as GET, POST, PUT, PATCH, DELETE, or HEAD.'
            );
          }
          options.method = verb;
          break;
        }
        case 'header': {
          const rawHeader = nextValue();
          const colonIdx = rawHeader.indexOf(':');
          const headerName = rawHeader.slice(0, Math.max(colonIdx, 0)).trim();
          if (!headerName) {
            throw invalidOption(
              `Invalid --header value "${rawHeader}". Expected "Name: Value".`,
              'Pass --header="Accept: application/json".'
            );
          }
          options.requestHeaders[headerName.toLowerCase()] = rawHeader.slice(colonIdx + 1).trim();
          break;
        }
        case 'verify-status': {
          const code = Number(nextValue());
          if (!Number.isInteger(code) || code < 100 || code > 599) {
            throw invalidOption(
              `Invalid HTTP status code: ${code}`,
              'Pass an HTTP status code between 100 and 599 (e.g. --verify-status=200).'
            );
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
            const expected = VERBOSITY_LEVELS.join(', ');
            throw invalidOption(
              `Invalid verbosity "${level}". Expected one of: ${expected}`,
              `Use one of: ${expected}`,
              'invalid_verbosity'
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

function emitJson(data) {
  console.log(JSON.stringify({ data }));
}

/**
 * Runs `task`, then closes the reporter's current progress line as done or failed.
 */
async function withProgress(reporter, task) {
  let result;
  try {
    result = await task();
  } catch (error) {
    reporter.fail();
    throw error;
  }
  reporter.stop();
  return result;
}

function assertSupportedPhp(adapter, phpVersion, recovery) {
  if (!adapter.supportedPhp || adapter.supportedPhp.includes(phpVersion)) {
    return;
  }
  const supported = adapter.supportedPhp.join(', ');
  throw new PlaygroundError(`${adapter.label} does not support PHP ${phpVersion}. Supported: ${supported}`, {
    code: 'invalid_php_version',
    exitCode: EXIT_CODES.VALIDATION,
    recovery,
    suggestions: [`Supported PHP versions for ${adapter.label}: ${supported}`],
  });
}

// Match the runtime's version precedence without booting PHP.
async function validateDryRun({ adapter, blueprintSource, version, phpVersion }, recovery) {
  const { loadBlueprint, validateBlueprintSteps } = await import('@cms-playground/core');
  const blueprint = blueprintSource ? (await loadBlueprint(blueprintSource)).blueprint : null;
  const preferred = blueprint?.preferredVersions;
  const effectiveVersion = version ?? preferred?.[adapter.name] ?? adapter.defaultVersion ?? null;
  const effectivePhp = String(phpVersion ?? preferred?.php ?? adapter.defaultPhp ?? '8.4');
  await adapter.validateVersion?.(effectiveVersion);
  assertSupportedPhp(adapter, effectivePhp, recovery);
  if (blueprint) {
    validateBlueprintSteps(blueprint, {
      adapterSteps: adapter.blueprintSteps ?? {},
      adapterStepSchemas: adapter.blueprintStepSchemas ?? {},
      source: blueprintSource,
    });
  }
  return { effectiveVersion, effectivePhp, blueprint };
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
  const createUiFor = (stream) =>
    createUi({
      env,
      stream,
      noColor: options.noColor,
      agentMode: options.agentMode,
      quiet: effectiveQuiet,
      verbosity: options.verbosity,
    });
  const ui = createUiFor(process.stdout);
  const logLine = effectiveQuiet ? () => {} : (line) => console.log(line);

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
      console.log(ui.isTTY && !options.all ? renderGlobalHelp(cliMap, { compact: true }) : HELP_TEXT);
    }

    return EXIT_CODES.OK;
  }

  // Never silently turn a preview or a status check into a write.
  if (options.dryRun || options.status) {
    const definition = findCommandHelp(buildCliMap(), command, subcommand);
    if (definition && options.dryRun && !definition.flags.some((flag) => flag.name === '--dry-run')) {
      throw invalidOption(
        `--dry-run is unsupported for ${definition.id}. No changes were made.`,
        command === 'cache'
          ? 'Inspect cached bundles with cms-playground cache ls.'
          : `Run cms-playground ${definition.id} --help.`
      );
    }
    if (definition && options.status && !definition.flags.some((flag) => flag.name === '--status')) {
      throw invalidOption(
        `--status is unsupported for ${definition.id}. No changes were made.`,
        command === 'sync' ? 'Use --direction=status to inspect changes.' : 'Use --status with fetch.'
      );
    }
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
        adapters: adapters.map(describeAdapter),
      });
    } else {
      console.log(ui.renderList(adapters, { compact: ui.isTTY && !options.all }));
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
      log: logLine,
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
      log: logLine,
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

  const readEnv = (name) => (typeof env?.[name] === 'string' ? env[name].trim() : '');
  const envCmsRaw = readEnv('CMS_PLAYGROUND_CMS');
  const envVersionRaw = readEnv('CMS_PLAYGROUND_VERSION');
  const envPhpRaw = readEnv('CMS_PLAYGROUND_PHP');
  const envBlueprintRaw = readEnv('CMS_PLAYGROUND_BLUEPRINT');

  const normalizeCmsName = (name) =>
    builtinAliases[String(name ?? '').toLowerCase()] ?? getAdapter(name)?.name ?? null;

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

  const resolvedBlueprint =
    resolveMaybeUrl(options.blueprint || envBlueprintRaw, baseDir) ?? resolveMaybeUrl(cfg.blueprint, cfgDir);

  const resolvedOutput = options.output ? resolve(baseDir, options.output) : null;
  const resolvedAutoMount =
    resolveAutoMount(options.autoMount, baseDir) ?? resolveAutoMount(cfg.autoMount, cfgDir);
  const effectiveMountsBeforeInstall = [...(cfg.mountsBeforeInstall ?? []), ...options.mountsBeforeInstall];
  const effectiveMounts = [...(cfg.mounts ?? []), ...options.mounts];
  const effectiveRemoteMount = options.remoteMount ?? cfg.remoteMount ?? null;
  const effectiveRemoteBranch = options.remoteBranch ?? cfg.remoteBranch ?? null;

  const adapter = await ensureBuiltinAdapter(resolvedCms);

  const siteOptions = {
    adapter,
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
  };

  const publishOptions = {
    target: options.targetExplicit ? options.target : (cfg.publishTarget ?? options.target),
    baseUrl: options.baseUrl,
    clean: options.clean,
    maxPages: options.maxPages,
    exclude: options.exclude,
    space: options.space ?? cfg.publishSpace ?? null,
    team: options.team ?? cfg.publishTeam ?? null,
    access: options.access ?? cfg.publishAccess ?? null,
    branch: effectiveRemoteBranch,
    message: options.message,
    dryRun: options.dryRun,
  };

  const printHeader = (action) => {
    if (!effectiveQuiet) {
      console.log(
        ui.renderCmsHeader({
          adapter,
          action,
          version: resolvedCmsVersion ?? adapter.defaultVersion,
          phpVersion: effectivePhpOption ?? adapter.defaultPhp,
        })
      );
    }
  };

  if (command === 'start') {
    if (options.dryRun) {
      if (options.reset && !resolvedSite) {
        throw invalidOption('--reset requires --site=<dir>', 'Specify a dedicated site directory.', 'missing_option');
      }
      if (options.login && typeof adapter.autoLogin !== 'function') {
        throw new PlaygroundError(`${adapter.label} adapter does not support --login auto-login`, {
          code: 'unsupported_operation',
          exitCode: EXIT_CODES.VALIDATION,
          suggestions: ['Start without --login.'],
        });
      }
      const { effectiveVersion, effectivePhp, blueprint } = await validateDryRun(siteOptions);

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
            `Could not detect a ${adapter.label} project, extension, plugin or theme in ${resolvedAutoMount}`,
            {
              code: 'auto_mount_not_found',
              exitCode: EXIT_CODES.NOT_FOUND,
              suggestions: ['Pass --cwd=<project-dir> or --auto-mount=<dir> pointing to a supported project directory.'],
            }
          );
        }
      }

      const blueprintSummary = blueprint ? {
        source: resolvedBlueprint,
        valid: true,
        stepsCount: (blueprint.steps ?? []).length,
      } : null;

      const dryRunReceipt = {
        dryRun: true,
        cms: adapter.name,
        version: effectiveVersion,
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
          ...publishOptions,
        }
      : null;

    const bootStarted = performance.now();
    const reporter = ui.createProgressReporter();
    const instance = await withProgress(reporter, () =>
      startPlayground({
        ...siteOptions,
        port: effectivePortOption,
        autoPortFallback: !options.portExplicit,
        host: effectiveHostOption,
        remoteMount: effectiveRemoteMount,
        remoteBranch: effectiveRemoteBranch,
        syncOnExit: options.syncOnExit,
        publishStatic: publishStaticConfig,
        autoLogin: options.login,
        workers: options.workers,
        log: reporter.log,
      })
    );
    const durationMs = performance.now() - bootStarted;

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
      writeFileAtomic(readyFilePath, `${JSON.stringify(startReceipt, null, 2)}\n`);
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
          loginRequested: options.login,
          remoteMount: instance.remoteMount,
          syncUrl: instance.syncUrl,
        })
      );
      reporter.startRequestLogging();
    }

    if (options.open) {
      const { openInBrowser } = await import('./open-browser.js');
      const url = options.login ? (instance.loginUrl ?? instance.adminUrl) : instance.url;
      openInBrowser(url, {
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

      const { effectiveVersion, effectivePhp, blueprint } = await validateDryRun(
        siteOptions,
        `cms-playground run-blueprint --${adapter.name} --php=${adapter.defaultPhp ?? adapter.supportedPhp?.[0]} --blueprint=${options.blueprint}`
      );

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
    if (resolvedBlueprint) {
      printHeader('Running blueprint');
    }
    const reporter = ui.createProgressReporter();
    const result = await withProgress(reporter, () =>
      runBlueprintHeadless({ ...siteOptions, log: reporter.log })
    );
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
    if (resolvedOutput) {
      printHeader('Building snapshot');
    }
    const reporter = ui.createProgressReporter();
    const result = await withProgress(reporter, () =>
      buildSnapshot({ ...siteOptions, outputPath: resolvedOutput, log: reporter.log })
    );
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
    // Even remote previews boot the site before the publisher sees --dry-run.
    if (options.dryRun && options.reset) {
      throw invalidOption(
        'Cannot reset a site during a publish preview.',
        'Remove --reset to preview the existing site.'
      );
    }
    if (options.dryRun && publishOptions.target.toLowerCase() === 'local') {
      throw invalidOption(
        'Local static exports do not support --dry-run. No changes were made.',
        'Use --dry-run with a remote publish target that supports previews.'
      );
    }
    const { publishStatic } = await import('@cms-playground/core/server');
    const outputDir = resolvedOutput
      ?? (typeof options.publishStatic === 'string'
        ? resolve(baseDir, options.publishStatic)
        : resolve(baseDir, './dist'));

    printHeader('Publishing static site');
    const reporter = ui.createProgressReporter();
    const result = await withProgress(reporter, () =>
      publishStatic({
        ...siteOptions,
        ...publishOptions,
        outputDir,
        remoteMount: effectiveRemoteMount,
        remoteBranch: effectiveRemoteBranch,
        log: reporter.log,
      })
    );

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
        const stderrUi = createUiFor(process.stderr);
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
    const checking = options.direction === 'status';
    const preview = checking || options.dryRun;
    const label = checking ? 'Local status' : `Preview ${options.direction}`;
    printHeader(preview ? label : `Syncing (${options.direction})`);
    const reporter = ui.createProgressReporter();
    const result = await withProgress(reporter, () =>
      syncRemoteSite({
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
        log: reporter.log,
      })
    );
    const durationMs = performance.now() - started;

    if (options.json) {
      emitJson(result);
    } else if (!options.quiet) {
      const action = preview ? label : `Sync ${options.direction} completed`;
      const summary = `${action} for ${result.location.formatted}.`;
      console.log(`${ui.palette.green(summary)} ${ui.palette.dim(`(${ui.formatDuration(durationMs)})`)}`);
      if (preview && result.diff) {
        const { added, modified, deleted } = result.diff;
        console.log(`  ${added.length} added, ${modified.length} modified, ${deleted.length} deleted`);
      } else {
        console.log(`  ${ui.palette.dim('Status:')} ${result.status}`);
      }
      if (preview) console.log('  No files written.');
    }

    return EXIT_CODES.OK;
  }

  if (command === 'cli') {
    const { runCmsCli } = await import('@cms-playground/core/server');
    const reporter = createUiFor(process.stderr).createProgressReporter();
    const { exitCode, stdout, stderr, version, phpVersion } = await withProgress(reporter, () =>
      runCmsCli({ ...siteOptions, args: passthrough, log: reporter.log })
    );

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
    const reporter = createUiFor(process.stderr).createProgressReporter();
    const { result, bodyText } = await withProgress(reporter, () =>
      fetchPlaygroundPage({
        ...siteOptions,
        path: subcommand ?? '/',
        method: options.method,
        requestHeaders: options.requestHeaders,
        requestBody: options.data,
        showHeaders: options.headers,
        showBody: options.body,
        summary: options.summary,
        outputPath: resolvedOutput,
        verifyStatus: options.verifyStatus,
        failOnPhpError: options.failOnPhpError,
        log: reporter.log,
      })
    );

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
}
