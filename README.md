# `@cms-playground`

Run Joomla, WordPress, Drupal, TYPO3, Kirby, or Laravel locally in PHP WebAssembly (`@php-wasm/node`) with zero PHP, web server, or database setup.

Requires Node.js 24.18+ and npm 11.16+.

## Usage

```bash
# Start a disposable CMS site (downloads and caches bundles automatically,
# and falls back to the next free port if 8790 is busy)
npx @cms-playground/cli start --joomla
npx @cms-playground/cli start --wp
npx @cms-playground/cli start --drupal
npx @cms-playground/cli start --typo3
npx @cms-playground/cli start --kirby
npx @cms-playground/cli start --laravel

# Pin CMS version, PHP version, and port
npx @cms-playground/cli start --joomla=5.4 --php=8.3 --port=8790
npx @cms-playground/cli start --wp=6.7 --php=8.4 --port=8791

# Enable local /__login auto-login and open the site in your default browser
npx @cms-playground/cli start --wp --login --open

# Bind an ephemeral port and write an atomic JSON ready receipt for scripts or CI
npx @cms-playground/cli start --joomla --port=0 --ready-file=./ready.json

# Auto-detect and mount a local extension, plugin, theme, module, or content directory
npx @cms-playground/cli start --joomla --auto-mount
npx @cms-playground/cli start --wp --auto-mount=./my-plugin

# Mount local folders explicitly (before or after CMS configure)
npx @cms-playground/cli start --joomla --mount=./my-plugin:/var/www/html/plugins/system/myplugin
npx @cms-playground/cli start --joomla --mount-before-install=./overlay:/var/www/html/overlay

# Validate or run a Blueprint (offline --dry-run, interactive, headless, or .zip snapshot)
npx @cms-playground/cli run-blueprint --joomla --blueprint=./blueprint.json --dry-run
npx @cms-playground/cli start --joomla --blueprint=./blueprint.json
npx @cms-playground/cli run-blueprint --joomla --blueprint=./blueprint.json
npx @cms-playground/cli build-snapshot --joomla --blueprint=./blueprint.json --output=./snapshot.zip

# Smoke-test a route in one shot (summary, body, headers, status, and PHP error checks)
npx @cms-playground/cli fetch / --wp --summary --verify-status=200 --fail-on-php-error
npx @cms-playground/cli fetch / --joomla --method=POST --data=ok --body

# Export and publish any CMS as a static site (headless or on-demand via POST /__publish)
npx @cms-playground/cli publish-static --wp --output=./dist
npx @cms-playground/cli publish-static --kirby --output=./dist --base-url=https://example.com --clean --fail-on-error
npx @cms-playground/cli start --joomla --publish-static=./dist

# Mount remote CMS state (Spacefast prototype or file://), sync DB changes, and publish remotely
npx @cms-playground/cli start --wp --remote-mount=spacefast://my-cms-state#main --sync-on-exit
npx @cms-playground/cli start --wp --remote-mount=spacefast://my-cms-state --publish-static --target=spacefast --space=my-public-site
npx @cms-playground/cli sync --wp --remote-mount=spacefast://my-cms-state#main --site=./my-site --direction=push
npx @cms-playground/cli publish-static --wp --remote-mount=spacefast://my-cms-state --target=spacefast --space=my-public-site

# Persist a local site directory, reset it cleanly, bind a custom host, or control verbosity
npx @cms-playground/cli start --joomla --site=./my-site --host=127.0.0.1 --verbosity=debug
npx @cms-playground/cli start --joomla --site=./my-site --reset
npx @cms-playground/cli run-blueprint --wp --blueprint=./blueprint.json --quiet

# Run a CMS native CLI (Joomla cli/joomla.php, TYPO3 bin/typo3, or Laravel Artisan) without local PHP
npx @cms-playground/cli cli --joomla -- user:list
npx @cms-playground/cli cli --laravel -- route:list

# Inspect or clear the local CMS bundle and prepared-site cache
npx @cms-playground/cli cache path
npx @cms-playground/cli cache ls
npx @cms-playground/cli cache clear --joomla

# List available CMS adapters (with ASCII logos, supported PHP versions, and admin paths)
npx @cms-playground/cli list
```

## Project config

Place a `.cms-playground.json` file in your project root to set defaults for `cms`, `version`, `php`, `blueprint`, `site`, `port`, `host`, `autoMount`, `mounts`, and `mountsBeforeInstall`. The CLI walks up from the current directory (or `--cwd`) to resolve it automatically, and explicit CLI flags override any config value.

```json
{
  "cms": "wp",
  "php": "8.4",
  "autoMount": true
}
```

## Coding agents and MCP

`@cms-playground/cli` ships offline documentation search, machine-readable receipts (`--json`, `CMS_PLAYGROUND_AGENT=1`, or `CI=1`), an `AGENTS.md` scaffolder, a bundled Agent Skill, and a local stdio MCP server exposing 10 tools (`list_adapters`, `start_playground`, `stop_playground`, `list_playgrounds`, `query_docs`, `publish_static`, `run_blueprint`, `run_cms_cli`, `fetch_page`, and `read_php_logs`).

```bash
# Install the bundled Agent Skill and configure MCP for Claude Code, Cursor, Codex, VS Code, or Antigravity
npx @cms-playground/cli setup agent --dry-run

# Scaffold or update the @cms-playground section in AGENTS.md
npx @cms-playground/cli agents init --dry-run

# Start the local stdio MCP server
npx @cms-playground/cli mcp

# Search bundled documentation offline or print the machine-readable CLI catalog
npx @cms-playground/cli docs blueprints
npx @cms-playground/cli map --paths
```

## GitHub Actions

Use the reusable composite action in [`action.yml`](action.yml) to boot any supported CMS in CI, cache bundles under `~/.cache/cms-playground/<cms>`, and expose `url`, `admin-url`, `username`, `password`, `pid`, and `json` outputs:

```yaml
- id: cms
  uses: fellyph/cms-playground@v0.4.0
  with:
    cms: wp
    php: '8.4'
    auto-mount: 'true'

- run: curl -fsS "${{ steps.cms.outputs.url }}/"
```

Supported `mode` inputs are `start` (default), `run-blueprint`, `build-snapshot`, and `publish-static`.

## Documentation

- [Getting Started](docs/GETTING-STARTED.md). Installation, commands, flags, project config, caching, and environment variables.
- [Laravel](docs/LARAVEL.md). Start an app with SQLite, preview local routes and Blade views, and run Artisan.
- [Hands-On Tutorial](docs/TUTORIAL.md). Walkthrough of testing all six adapters, Blueprints, mounts, native CLI, and snapshots.
- [Blueprints](docs/BLUEPRINTS.md). Core and CMS-specific Blueprint steps with JSON examples.
- [Writing a CMS Adapter](docs/ADAPTERS.md). Adapter contract and steps to add a new CMS.
- [Roadmap](ROADMAP.md). Phased plan modeled on `@wp-playground/cli`.

## Workspace structure

- [`packages/core`](packages/core) (`@cms-playground/core`). Shared `@php-wasm/node` bootstrap, copy-on-write `OverlayFS` and prepared-site cache (`~/.cache/cms-playground`), request serialization queue, HTTP server with `/__login` and `/__publish`, `NODEFS` mounts, snapshot packer, static exporter, and Blueprint runner.
- [`packages/joomla`](packages/joomla) (`@cms-playground/joomla`). Joomla adapter using pre-installed SQLite bundles from `joomla-projects/joomla-playground`, on-demand `/media/*` static caching, SEF rewrites, XML `--auto-mount`, and `cli/joomla.php` support.
- [`packages/wordpress`](packages/wordpress) (`@cms-playground/wordpress`). WordPress adapter using official WordPress zips and `sqlite-database-integration`, auto-install on SQLite, plugin and theme `--auto-mount`, and WordPress Blueprint steps.
- [`packages/drupal`](packages/drupal) (`@cms-playground/drupal`). Drupal adapter using official Drupal zips, automatic SQLite installation, `*.info.yml` module and theme `--auto-mount`, and Drupal Blueprint steps.
- [`packages/typo3`](packages/typo3) (`@cms-playground/typo3`). TYPO3 adapter using official TYPO3 release zips, non-interactive SQLite setup, `ext_emconf.php` and `composer.json` `--auto-mount`, and native `typo3` CLI support.
- [`packages/kirby`](packages/kirby) (`@cms-playground/kirby`). Kirby adapter using the official Starterkit (flat-file, zero database), automatic Panel admin account creation, plugin, site, and content `--auto-mount`, and Kirby Blueprint steps.
- [`packages/laravel`](packages/laravel) (`@cms-playground/laravel`). Laravel 12 and 13 with Composer, SQLite, Artisan, and a `public/` web root.
- [`packages/cli`](packages/cli) (`@cms-playground/cli`). Lazy-loading CLI entrypoint (`cms-playground`), terminal UI with per-CMS ASCII logos and structured errors, `.cms-playground.json` config loader, one-shot `fetch`, offline `docs` index, `setup agent`, `agents init`, and stdio MCP server.
- [`action.yml`](action.yml). Reusable GitHub Action for CI workflows.

## Testing

```bash
# Unit tests, PHP-WASM core tests, Action tests, website tests, and automated docs tests
npm test

# Fast offline CLI end-to-end tests (spawns real cms-playground processes)
npm run test:e2e:cli

# Live end-to-end tests against real CMS bundles
npm run test:e2e:joomla
npm run test:e2e:wp
npm run test:e2e:drupal
npm run test:e2e:typo3
npm run test:e2e:kirby
npm run test:e2e:laravel

# All end-to-end tests
npm run test:e2e
```

The test suite verifies all package unit tests, live PHP 8.4 WebAssembly HTTP, Blueprint, and snapshot tests, reusable Action tests, automated documentation tests (`tests/docs.test.mjs`), website build checks (`tests/website.test.mjs`), and end-to-end CLI tests (`tests/e2e/*.e2e.test.mjs`).

## Publishing the npm workspaces

Use Node.js 24.18+ and npm 11.16+. From the repository root:

```sh
npm ci
npm test
npm run release:check
npm run release:preview
npm run release:publish -- --dry-run
npm login --registry=https://registry.npmjs.org/
npm run release:publish
```

`npm run release:check` validates that workspace versions and internal dependency pins match and that no test or temporary files leak into any tarball. The publish command releases core, then the adapters, then the CLI to the public npm registry. If publishing stops midway, check each version with `npm view <package>@<version> version --registry=https://registry.npmjs.org/`. Resume with `npm publish -w <package> --access public --registry=https://registry.npmjs.org/` for each remaining workspace in the same order.

For a subsequent release, start from the last released revision and run `npm run release:patch`, `npm run release:minor`, or `npm run release:major` once. This bumps the workspaces, aligns internal dependency pins, and refreshes the lockfile. Review and commit those changes, then push a matching annotated `vX.Y.Z` tag (`git tag -a vX.Y.Z -m "vX.Y.Z" && git push origin main vX.Y.Z`) to trigger `.github/workflows/release.yml` (which verifies tests and tarballs, publishes with `--provenance`, and creates a GitHub Release), or run the workflow manually with `dry_run` enabled to test the release pipeline first. From an empty directory, verify the published CLI with `npx @cms-playground/cli list` and `npx @cms-playground/cli start --wp`.
