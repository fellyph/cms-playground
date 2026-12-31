---
name: cms-playground
description: "Run Joomla, WordPress, Drupal, TYPO3, Kirby, or Laravel locally in WebAssembly (@php-wasm/node) using @cms-playground/cli with zero server or database setup. Use when an agent needs to boot a disposable or persistent PHP CMS instance, auto-mount a local extension/plugin/theme, run HTTP fetch checks, run headless Blueprints, export .zip snapshots, publish static sites, execute native CMS CLIs, query offline docs/map catalogs, or control Playgrounds over MCP."
---

# `@cms-playground`

Use `@cms-playground/cli` (`npx @cms-playground/cli` or `cms-playground`) to boot disposable or persistent PHP CMS environments inside Node.js WebAssembly (`@php-wasm/node`). No Apache, Nginx, MySQL, Docker, or local PHP installation is required.

## Supported CMS Adapters

Pick one CMS flag per command:

- `--joomla[=<ver>]` for Joomla (SQLite pre-installed bundles, native CLI `cli/joomla.php`)
- `--wp[=<ver>]` (or `--wordpress[=<ver>]`) for WordPress (SQLite database integration)
- `--drupal[=<ver>]` for Drupal on SQLite
- `--typo3[=<ver>]` for TYPO3 on SQLite (native CLI `typo3/sysext/core/bin/typo3`)
- `--kirby[=<ver>]` for the flat-file Kirby Starterkit
- `--laravel` for Laravel 13 or `--laravel=12` for Laravel 12 on SQLite. Only `public/` is served. Check `/up` and omit `--login` because there is no built-in admin account.

Run `cms-playground list` (or `cms-playground list --json`) to inspect registered adapters, default versions, admin paths, and supported PHP versions.

## Common Workflows

### 1. Start a local CMS server

```bash
# Disposable instances (downloaded and cached in ~/.cache/cms-playground)
cms-playground start --joomla
cms-playground start --wp=6.7 --php=8.4 --port=8791
cms-playground start --drupal --port=0 --json
cms-playground start --typo3
cms-playground start --kirby
cms-playground start --laravel

# Reuse or reset a persistent local site directory
cms-playground start --joomla --site=./my-joomla-site
cms-playground start --joomla --site=./my-joomla-site --reset

# Start with on-demand static publishing enabled at POST /__publish
cms-playground start --wp --publish-static=./dist
```

### 2. Develop and test a local extension, plugin, or theme

Use `--auto-mount` to detect the project in the current working directory (or `--auto-mount=<dir>`), mount it into the VFS, and install or activate it:

```bash
cms-playground start --joomla --auto-mount
cms-playground start --wp --auto-mount=./my-plugin
cms-playground start --drupal --auto-mount=./my-module
cms-playground start --typo3 --auto-mount=./my-extension
cms-playground start --kirby --auto-mount=./my-site
cms-playground start --laravel --auto-mount=./my-app
```

For explicit mounts:

- `--mount=<host:vfs>` mounts after CMS configuration (repeatable)
- `--mount-before-install=<host:vfs>` mounts before CMS configuration (for config or DB drop-ins)

### 3. Verify HTTP routes in one shot (`fetch`)

Boot an ephemeral instance, follow local redirects, check HTTP status, and fail if PHP errors appear:

```bash
cms-playground fetch / --wp --auto-mount --verify-status=200 --fail-on-php-error --json
cms-playground fetch /administrator/ --joomla --headers --output=./admin.html
```

### 4. Run Blueprints headlessly (CI and automation)

Execute a Blueprint JSON file or URL without starting an HTTP server:

```bash
cms-playground run-blueprint --joomla --blueprint=./blueprint.json
cms-playground run-blueprint --wp --auto-mount --blueprint=./setup.json --json
```

### 5. Build a portable `.zip` snapshot

```bash
cms-playground build-snapshot --joomla --blueprint=./blueprint.json --output=./snapshot.zip
```

### 6. Export and publish a static site (`publish-static`)

Crawl the booted CMS, rewrite URLs, and write a static bundle with `.cms-playground-manifest.json`:

```bash
cms-playground publish-static --wp --output=./dist --clean --fail-on-error
cms-playground publish-static --kirby --output=./dist --base-url=https://example.com --max-pages=200
```

### 7. Run a CMS native CLI without local PHP

Pass native CLI arguments after `--`:

```bash
cms-playground cli --joomla -- user:list
cms-playground cli --joomla --site=./my-joomla-site -- cache:clean
cms-playground cli --typo3 -- cache:flush
cms-playground cli --laravel -- route:list
```

### 8. Inspect or clear the bundle cache

```bash
cms-playground cache path
cms-playground cache ls --json
cms-playground cache clear --joomla
```

### 9. Agent setup, MCP server, and offline discovery

Configure coding agents, scaffold `AGENTS.md`, or query CLI schemas and offline documentation:

```bash
# Preview or install the bundled skill and MCP server entry
cms-playground setup agent --dry-run
cms-playground setup agent --agent claude-code --project --yes

# Scaffold or update the @cms-playground block in AGENTS.md
cms-playground agents init --cwd=./my-plugin --dry-run

# Start the local stdio MCP server (tools: list_adapters, start_playground, stop_playground, run_blueprint, run_cms_cli, fetch_page, read_php_logs)
cms-playground mcp

# Inspect machine-readable CLI and Blueprint schemas offline
cms-playground map --json
cms-playground map --paths

# Search bundled documentation and live adapter Blueprint steps offline
cms-playground docs adapter-steps
cms-playground docs --all --json
```

## Tips for Agents

- Pass `--json` or set `CMS_PLAYGROUND_AGENT=1` (or `CI=1`) to enable agent mode: non-interactive execution, no ANSI colors, `{ data }` JSON receipts on stdout, `{ error }` payloads with `recovery` and `suggestions` on stderr, and classified exit codes.
- Pass `--cwd=<path>` to resolve relative paths (`--site`, `--blueprint`, `--mount`, `--auto-mount`, `--output`) from a target directory without changing the process working directory.
- Pass `--reset` with `--site=<dir>` to cleanly re-initialize a persistent site directory from a fresh bundle.
- Use `--verbosity=quiet` (or `--quiet`) for clean output, and `--verbosity=debug` when diagnosing boot, mount, or Blueprint issues.
- Use `--port=0` so parallel runs bind a free ephemeral port without colliding on `8790`.
- Bundles cache under `~/.cache/cms-playground` (override with `CMS_PLAYGROUND_CACHE_DIR`).
- Read [references/blueprints.md](references/blueprints.md) for Blueprint JSON schemas, CMS-specific steps, and Admin content recipes across Joomla, Drupal, TYPO3, Kirby, and WordPress.
