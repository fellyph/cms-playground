// Dynamic machine-readable CLI and Blueprint catalog for `cms-playground map`.

import { CORE_STEPS, CORE_STEP_SCHEMAS, listAdapters } from '@cms-playground/core';
import { builtinAdapters } from './builtin-adapters.js';

const GLOBAL_FLAGS = Object.freeze([
  { name: '--cwd', value: '<path>', description: 'Resolve relative paths from <path>' },
  { name: '--json', value: null, description: 'Emit machine-readable JSON receipts to stdout and structured errors to stderr' },
  { name: '--verbosity', value: '<level>', description: 'Logging level: quiet, normal, debug (default: normal)' },
  { name: '--quiet', value: null, description: 'Alias for --verbosity=quiet' },
  { name: '--help', aliases: ['-h'], value: null, description: 'Show help message' },
]);

const GLOBAL_FLAG_NAMES = new Set(GLOBAL_FLAGS.map((flag) => flag.name));

const REMOTE_MOUNT_FLAGS = Object.freeze([
  { name: '--remote-mount', aliases: ['--remote'], value: '<uri>', description: 'Mount a remote site repository or Spacefast source URI' },
  { name: '--remote-branch', value: '<branch>', description: 'Branch to use for remote mount, publish, or sync' },
  { name: '--sync-on-exit', value: null, description: 'Automatically push local changes to the remote mount on exit' },
]);

const STATIC_PUBLISH_FLAGS = Object.freeze([
  { name: '--base-url', value: '<url>', description: 'Canonical production base URL for static export (default: relative paths)' },
  { name: '--target', value: '<name>', description: 'Static publish target (default: local, e.g. spacefast)' },
  { name: '--space', value: '<name|id>', description: 'Target Spacefast space slug or ID for remote static publishing' },
  { name: '--team', value: '<name|id>', description: 'Target Spacefast team slug or ID for remote static publishing' },
  { name: '--access', value: '<level>', description: 'Access level for remote static publish: private, team, public' },
  { name: '--message', value: '<text>', description: 'Commit or deployment message for remote publish/sync' },
  { name: '--clean', value: null, description: 'Remove stale files from previous static publish manifest' },
  { name: '--fail-on-error', value: null, description: 'Exit non-zero if static crawl encounters broken internal links' },
  { name: '--max-pages', value: '<number>', description: 'Maximum HTML pages to crawl during static export (default: 500)' },
  { name: '--exclude', value: '<prefix>', repeatable: true, description: 'Additional URL prefix to skip during static export' },
]);

const SHARED_CMS_RUNTIME_FLAGS = Object.freeze([
  { name: '--php', value: '<version>', description: 'PHP version supported by the selected CMS' },
  { name: '--site', value: '<dir>', description: 'Mount an existing local site directory instead of a fresh bundle' },
  { name: '--reset', value: null, description: 'Re-initialize a persistent --site directory from a fresh bundle' },
  { name: '--blueprint', value: '<file|url>', description: 'Blueprint JSON file path or URL to execute after boot' },
  { name: '--mount', value: '<src:vfs>', repeatable: true, description: 'Mount a host folder into VFS after configure' },
  { name: '--mount-before-install', value: '<src:vfs>', repeatable: true, description: 'Mount a host folder into VFS before configure' },
  { name: '--auto-mount', value: '[dir]', description: 'Auto-detect and mount a project, extension, plugin or theme (default: CWD)' },
]);

function buildCmsSelectionFlags(adapters) {
  return adapters.map((adapter) => ({
    name: `--${adapter.name}`,
    aliases: (adapter.aliases ?? []).filter((a) => a !== adapter.name).map((a) => `--${a}`),
    value: '[version]',
    description: [
      `Run ${adapter.label} (default: ${adapter.defaultVersion ?? 'latest'})`,
      adapter.supportedPhp?.length && `PHP ${adapter.supportedPhp.join(', ')} (default ${adapter.defaultPhp})`,
      adapter.cliEntrypoint && `CLI ${adapter.cliEntrypoint}`,
    ].filter(Boolean).join(' · '),
  }));
}

/**
 * Public metadata of an adapter, as `list --json`, `map --json` and the MCP server report it.
 */
export function describeAdapter(adapter) {
  return {
    name: adapter.name,
    aliases: [...(adapter.aliases ?? [])],
    label: adapter.label,
    defaultVersion: adapter.defaultVersion ?? null,
    defaultPhp: adapter.defaultPhp ?? null,
    supportedPhp: [...(adapter.supportedPhp ?? [])],
    adminPath: adapter.adminPath === undefined ? '/' : adapter.adminPath,
    cliEntrypoint: adapter.cliEntrypoint ?? null,
  };
}

/**
 * Dynamically builds the machine-readable CLI & Blueprint catalog from registered adapters and core definitions.
 */
export function buildCliMap() {
  const loadedAdapters = listAdapters();
  const registeredAdapters = loadedAdapters.length > 0 ? loadedAdapters : builtinAdapters;
  const cmsFlags = buildCmsSelectionFlags(registeredAdapters);
  const cliAdapters = registeredAdapters.filter((a) => Boolean(a.cliEntrypoint));

  const commands = [
    {
      id: 'start',
      usage: 'cms-playground start --<cms>[=<version>] [options]',
      description: 'Boot a CMS in PHP-WASM and start a local HTTP server',
      flags: [
        ...cmsFlags,
        ...SHARED_CMS_RUNTIME_FLAGS,
        { name: '--port', value: '<number>', description: 'Local HTTP port (default: 8790, 0 for ephemeral)' },
        { name: '--host', value: '<address>', description: 'Bind address (default: 127.0.0.1)' },
        { name: '--workers', value: '<n|auto>', description: 'Number of PHP-WASM request workers (default: 1, "auto" for min(6, cpus-1))' },
        { name: '--ready-file', value: '<path>', description: 'Atomically write JSON ready receipt to <path> when listening' },
        { name: '--login', value: null, description: 'Enable local /__login for adapters with auto-login support' },
        { name: '--open', value: null, description: 'Open the site or auto-login URL in your default browser' },
        { name: '--dry-run', value: null, description: 'Validate --auto-mount and --blueprint without booting PHP-WASM' },
        { name: '--publish-static', value: '[dir]', description: 'Enable static publishing on start via /__publish (default dir: ./dist)' },
        ...REMOTE_MOUNT_FLAGS,
        ...STATIC_PUBLISH_FLAGS,
        ...GLOBAL_FLAGS,
      ],
    },
    {
      id: 'run-blueprint',
      usage: 'cms-playground run-blueprint --<cms>[=<version>] --blueprint=<file|url> [options]',
      description: 'Run a Blueprint headlessly without starting an HTTP server',
      flags: [
        ...cmsFlags,
        ...SHARED_CMS_RUNTIME_FLAGS.map((flag) =>
          flag.name === '--blueprint' ? { ...flag, required: true } : flag
        ),
        { name: '--dry-run', value: null, description: 'Validate Blueprint JSON and step schemas without booting PHP-WASM' },
        ...GLOBAL_FLAGS,
      ],
    },
    {
      id: 'build-snapshot',
      usage: 'cms-playground build-snapshot --<cms>[=<version>] --output=<path> [options]',
      description: 'Boot a CMS, optionally run a Blueprint, and export a .zip snapshot',
      flags: [
        ...cmsFlags,
        { name: '--output', value: '<path>', required: true, description: 'Output .zip path for build-snapshot' },
        ...SHARED_CMS_RUNTIME_FLAGS,
        ...GLOBAL_FLAGS,
      ],
    },
    {
      id: 'publish-static',
      usage: 'cms-playground publish-static --<cms>[=<version>] [--output=./dist] [--base-url=<url>] [options]',
      description: 'Boot a CMS headlessly and export/publish a static version of the site',
      flags: [
        ...cmsFlags,
        { name: '--output', value: '<path>', description: 'Output directory for publish-static (default: ./dist)' },
        { name: '--dry-run', value: null, description: 'Preview remote static publish without uploading' },
        ...REMOTE_MOUNT_FLAGS.filter((f) => f.name !== '--sync-on-exit'),
        ...STATIC_PUBLISH_FLAGS,
        ...SHARED_CMS_RUNTIME_FLAGS,
        ...GLOBAL_FLAGS,
      ],
    },
    {
      id: 'sync',
      usage: 'cms-playground sync --<cms>[=<version>] --remote-mount=<uri> [options]',
      description: 'Synchronize a local CMS site directory with a remote mount (push, pull, or status)',
      flags: [
        ...cmsFlags,
        ...REMOTE_MOUNT_FLAGS.filter((f) => f.name !== '--sync-on-exit'),
        { name: '--site', value: '<dir>', description: 'Local site directory to synchronize' },
        { name: '--direction', value: '<mode>', description: 'Sync direction: push, pull, or status (default: push)' },
        { name: '--force', value: null, description: 'Force overwrite conflicting remote or local changes' },
        { name: '--dry-run', value: null, description: 'Preview planned sync operations without applying changes' },
        { name: '--message', value: '<text>', description: 'Commit message for sync push' },
        ...GLOBAL_FLAGS,
      ],
    },
    {
      id: 'cli',
      usage: 'cms-playground cli --<cms>[=<version>] [options] -- <cms-cli-args...>',
      description: 'Run the CMS\'s native CLI in PHP-WASM',
      flags: [
        ...buildCmsSelectionFlags(cliAdapters),
        ...SHARED_CMS_RUNTIME_FLAGS,
        ...GLOBAL_FLAGS,
      ],
    },
    {
      id: 'fetch',
      usage: 'cms-playground fetch [path] --<cms>[=<version>] [options]',
      description: 'Execute a one-shot HTTP request and verification against a booted CMS route',
      flags: [
        ...cmsFlags,
        ...SHARED_CMS_RUNTIME_FLAGS,
        { name: '--status', value: null, description: 'Report HTTP status line only' },
        { name: '--headers', value: null, description: 'Include HTTP response headers' },
        { name: '--summary', value: null, description: 'Extract HTML <title> and bounded text excerpt' },
        { name: '--body', value: null, description: 'Print response body to stdout (and include body in --json)' },
        { name: '--method', value: '<verb>', description: 'HTTP request method (default: GET)' },
        { name: '--header', value: '<name: value>', repeatable: true, description: 'Custom HTTP request header' },
        { name: '--data', value: '<payload>', description: 'HTTP request body payload' },
        { name: '--output', value: '<file>', description: 'Write response body to a file' },
        { name: '--verify-status', value: '<code>', description: 'Exit non-zero if HTTP status does not match' },
        { name: '--fail-on-php-error', value: null, description: 'Exit non-zero if PHP errors are detected' },
        ...GLOBAL_FLAGS,
      ],
    },
    {
      id: 'setup agent',
      usage: 'cms-playground setup agent [--agent <id>] [--project] [--yes] [--skip-mcp] [--dry-run] [--force]',
      description: 'Install the bundled Agent Skill and configure MCP for coding agents',
      flags: [
        { name: '--agent', value: '<id>', repeatable: true, description: 'Target agent (auto, all, claude-code, cursor, codex, vscode, antigravity, generic)' },
        { name: '--project', aliases: ['-p'], value: null, description: 'Install skill and MCP config into the current project' },
        { name: '--yes', aliases: ['-y'], value: null, description: 'Skip confirmation prompts' },
        { name: '--skip-mcp', value: null, description: 'Install the bundled skill without writing MCP config' },
        { name: '--dry-run', value: null, description: 'Preview planned file and config changes without writing' },
        { name: '--force', value: null, description: 'Overwrite locally modified skill files' },
        ...GLOBAL_FLAGS,
      ],
    },
    {
      id: 'agents init',
      usage: 'cms-playground agents init [--cwd=<path>] [--dry-run] [--json]',
      description: 'Scaffold or idempotently update the @cms-playground guidance block in AGENTS.md',
      flags: [
        { name: '--dry-run', value: null, description: 'Preview planned AGENTS.md changes without writing' },
        ...GLOBAL_FLAGS,
      ],
    },
    {
      id: 'cache',
      usage: 'cms-playground cache <path|ls|clear> [--<cms>] [--json]',
      description: 'Inspect or clear the local CMS bundle cache (path, ls, clear)',
      flags: [...cmsFlags, ...GLOBAL_FLAGS],
    },
    {
      id: 'mcp',
      usage: 'cms-playground mcp [--cwd=<path>]',
      description: 'Start a local stdio MCP server for coding agents',
      flags: [
        { name: '--cwd', value: '<path>', description: 'Resolve relative paths from <path>' },
        { name: '--help', aliases: ['-h'], value: null, description: 'Show help message' },
      ],
    },
    {
      id: 'doctor',
      usage: 'cms-playground doctor [--<cms>] [--port=<number>] [--cwd=<path>] [--json]',
      description: 'Run preflight checks for Node.js, PHP-WASM, cache, port availability, and auto-mount',
      flags: [
        ...cmsFlags,
        { name: '--port', value: '<number>', description: 'Port to probe for availability (default: 8790, 0 to skip)' },
        { name: '--host', value: '<address>', description: 'Bind address to probe (default: 127.0.0.1)' },
        ...GLOBAL_FLAGS,
      ],
    },
    {
      id: 'docs',
      usage: 'cms-playground docs [query...] [--all] [--json]',
      description: 'Search bundled documentation offline (list topics, search query, or print full page)',
      flags: [
        { name: '--all', value: null, description: 'Return the full documentation catalog in one call' },
        ...GLOBAL_FLAGS,
      ],
    },
    {
      id: 'list',
      usage: 'cms-playground list [--all] [--json]',
      description: 'Show registered CMS adapters and supported PHP versions',
      flags: [
        { name: '--all', value: null, description: 'Include aliases, PHP versions, and admin paths' },
        ...GLOBAL_FLAGS,
      ],
    },
    {
      id: 'map',
      usage: 'cms-playground map [--json | --paths]',
      description: 'Output a machine-readable catalog of CLI commands, adapters, and Blueprint steps',
      flags: [
        { name: '--paths', value: null, description: 'Print canonical command invocations one per line' },
        ...GLOBAL_FLAGS,
      ],
    },
  ];

  const adapters = registeredAdapters.map(describeAdapter);

  const blueprintSteps = [];

  for (const stepName of Object.keys(CORE_STEPS)) {
    const schema = CORE_STEP_SCHEMAS[stepName] ?? {};
    blueprintSteps.push({
      step: stepName,
      scope: 'core',
      adapter: null,
      requiredFields: [...(schema.requiredFields ?? [])],
      optionalFields: [...(schema.optionalFields ?? [])],
      description: schema.description ?? '',
    });
  }

  for (const adapter of registeredAdapters) {
    for (const stepName of Object.keys(adapter.blueprintSteps ?? {})) {
      const schema = adapter.blueprintStepSchemas?.[stepName] ?? {};
      blueprintSteps.push({
        step: stepName,
        scope: 'adapter',
        adapter: adapter.name,
        requiredFields: [...(schema.requiredFields ?? [])],
        optionalFields: [...(schema.optionalFields ?? [])],
        description: schema.description ?? '',
      });
    }
  }

  return { commands, adapters, blueprintSteps };
}

/**
 * Generates canonical one-per-line command invocations for `cms-playground map --paths`.
 */
export function buildCliPaths(map = buildCliMap()) {
  const paths = [];

  for (const adapter of map.adapters) {
    paths.push(`cms-playground start --${adapter.name}`);
  }

  for (const adapter of map.adapters) {
    paths.push(`cms-playground run-blueprint --${adapter.name} --blueprint=<file|url>`);
  }

  for (const adapter of map.adapters) {
    paths.push(`cms-playground build-snapshot --${adapter.name} --output=<path>`);
  }

  for (const adapter of map.adapters) {
    paths.push(`cms-playground publish-static --${adapter.name}`);
  }

  for (const adapter of map.adapters) {
    paths.push(`cms-playground sync --${adapter.name} --remote-mount=<uri>`);
  }

  for (const adapter of map.adapters) {
    if (adapter.cliEntrypoint) {
      paths.push(`cms-playground cli --${adapter.name} -- <args...>`);
    }
  }

  for (const adapter of map.adapters) {
    paths.push(`cms-playground fetch / --${adapter.name}`);
  }

  paths.push('cms-playground setup agent');
  paths.push('cms-playground agents init');
  paths.push('cms-playground cache path');
  paths.push('cms-playground cache ls');
  paths.push('cms-playground cache clear');
  paths.push('cms-playground mcp');
  paths.push('cms-playground doctor');
  paths.push('cms-playground doctor --json');
  paths.push('cms-playground docs');
  paths.push('cms-playground docs --all --json');
  paths.push('cms-playground list');
  paths.push('cms-playground map');
  paths.push('cms-playground map --json');
  paths.push('cms-playground map --paths');

  return paths;
}

function formatFlagSignature(flag) {
  const shortAlias = (flag.aliases ?? []).find((alias) => alias.startsWith('-') && !alias.startsWith('--'));
  const base = shortAlias ? `${shortAlias}, ${flag.name}` : flag.name;
  if (!flag.value) {
    return base;
  }
  if (flag.value.startsWith('[') && flag.value.endsWith(']')) {
    return `${base}[=${flag.value.slice(1, -1)}]`;
  }
  return `${base}=${flag.value}`;
}

function formatFlagRows(flags) {
  if (!flags || flags.length === 0) {
    return [];
  }
  const rows = flags.map((flag) => [formatFlagSignature(flag), flag.description ?? '']);
  const width = Math.max(26, ...rows.map(([sig]) => sig.length + 2));
  return rows.map(([sig, desc]) => `  ${sig.padEnd(width)}${desc}`);
}

/**
 * Looks up a command entry in the map by command (and optional subcommand).
 */
export function findCommandHelp(cliMap, command, subcommand = null) {
  if (!command) {
    return null;
  }
  const commands = cliMap?.commands ?? [];
  if (subcommand) {
    const compound = commands.find((c) => c.id === `${command} ${subcommand}`);
    if (compound) {
      return compound;
    }
  }
  const exact = commands.find((c) => c.id === command);
  if (exact) {
    return exact;
  }
  return commands.find((c) => c.id.startsWith(`${command} `)) ?? null;
}

/**
 * Renders focused help text for a single command definition from buildCliMap().
 */
export function renderCommandHelp(cmdDef) {
  const commandFlags = (cmdDef.flags ?? []).filter((f) => !GLOBAL_FLAG_NAMES.has(f.name));
  const globalFlags = (cmdDef.flags ?? []).filter((f) => GLOBAL_FLAG_NAMES.has(f.name));

  const lines = [
    `@cms-playground/cli — ${cmdDef.id}`,
    '',
    cmdDef.description,
    '',
    'Usage:',
    `  ${cmdDef.usage}`,
  ];

  if (commandFlags.length > 0) {
    lines.push('', 'Options:', ...formatFlagRows(commandFlags));
  }

  if (globalFlags.length > 0) {
    lines.push('', 'Global Options:', ...formatFlagRows(globalFlags));
  }

  lines.push('', 'Run "cms-playground --help" to view all commands.');
  return lines.join('\n');
}

function renderCompactHelp(commands, cmsFlags) {
  const groups = [
    ['Run', ['start', 'fetch', 'cli', 'run-blueprint']],
    ['Export', ['build-snapshot', 'publish-static']],
    ['Manage', ['sync', 'cache', 'doctor']],
    ['Explore', ['list', 'docs', 'map']],
    ['Agents', ['setup agent', 'agents init', 'mcp']],
  ];
  const available = new Set(commands.map((cmd) => cmd.id));
  const rows = [];
  for (const [label, ids] of groups) {
    const names = ids.filter((id) => available.delete(id));
    if (names.length) rows.push(`  ${label.padEnd(9)}${names.join(', ')}`);
  }
  if (available.size) rows.push(`  Other    ${[...available].join(', ')}`);
  const cmsRows = [];
  for (let i = 0; i < cmsFlags.length; i += 3) {
    cmsRows.push(`  ${cmsFlags.slice(i, i + 3).map((flag) => flag.name).join(' ')}`);
  }
  return [
    'CMS Playground',
    'Usage: cms-playground <command> [options]',
    '',
    'Start a site or check a page',
    '  cms-playground start --wp --open',
    '  cms-playground fetch / --wp --summary',
    '',
    'Choose one CMS',
    ...cmsRows,
    '',
    ...rows,
    '',
    'Options for one command',
    '  cms-playground start --help',
    'Full reference',
    '  cms-playground --help --all',
  ].join('\n');
}

/**
 * Renders global CLI help derived directly from the shared map catalog.
 */
export function renderGlobalHelp(cliMap = buildCliMap(), { compact = false } = {}) {
  const commands = cliMap.commands ?? [];
  const cmsFlags = buildCmsSelectionFlags(
    (cliMap.adapters ?? []).length > 0 ? cliMap.adapters : builtinAdapters
  );
  if (compact) return renderCompactHelp(commands, cmsFlags);

  const cmsFlagNames = new Set(cmsFlags.map((f) => f.name));

  const uniqueOptions = new Map();
  for (const cmd of commands) {
    for (const flag of cmd.flags ?? []) {
      if (cmsFlagNames.has(flag.name) || GLOBAL_FLAG_NAMES.has(flag.name)) {
        continue;
      }
      if (!uniqueOptions.has(flag.name)) {
        uniqueOptions.set(flag.name, flag);
      }
    }
  }

  const cmdIdWidth = Math.max(16, ...commands.map((c) => c.id.length + 2));
  if (uniqueOptions.has('--all')) {
    uniqueOptions.set('--all', {
      ...uniqueOptions.get('--all'),
      description: 'Show full details for --help, list, or docs',
    });
  }

  const lines = [
    '@cms-playground/cli — Run PHP CMSs locally in WebAssembly with zero setup',
    '',
    'Usage:',
    ...commands.map((c) => `  ${c.usage}`),
    '',
    'Commands:',
    ...commands.map((c) => `  ${c.id.padEnd(cmdIdWidth)}${c.description}`),
    '',
    'CMS Selection (pick one):',
    ...formatFlagRows(cmsFlags),
    '',
    'Options:',
    ...formatFlagRows([...uniqueOptions.values(), ...GLOBAL_FLAGS]),
    '',
    'Run "cms-playground <command> --help" for command-specific options.',
    '',
    'Environment:',
    '  CMS_PLAYGROUND_AGENT=1 | CI=1  Enable agent mode (--json, non-interactive, no ANSI colors)',
  ];

  return lines.join('\n');
}
