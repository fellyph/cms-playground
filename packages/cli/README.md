# @cms-playground/cli

Run Joomla, WordPress, Drupal, TYPO3, Kirby, or Laravel locally in PHP WebAssembly (`@php-wasm/node`) with zero PHP or database setup. Requires Node.js 24.18 or later and npm 11.16 or later.

```sh
npx @cms-playground/cli list
npx @cms-playground/cli start --wp --login --open
npx @cms-playground/cli start --joomla
npx @cms-playground/cli start --drupal
npx @cms-playground/cli start --typo3
npx @cms-playground/cli start --kirby
npx @cms-playground/cli start --laravel
npx @cms-playground/cli fetch / --wp --summary --verify-status=200
npx @cms-playground/cli mcp
npx @cms-playground/cli docs
```

The first run downloads and prepares the CMS in `~/.cache/cms-playground`. Subsequent boots reuse cached files. Press Ctrl+C to stop a running server.

## Laravel and Artisan

```sh
npx @cms-playground/cli fetch /up --laravel --verify-status=200
npx @cms-playground/cli cli --laravel -- route:list
```

The first run installs Laravel 13 with Composer inside PHP-WASM. Use `--laravel=12` for Laravel 12. Run `npx @cms-playground/cli docs laravel` for local project and SQLite setup.

Use `--help` for examples or `start --help` for startup options. In a terminal, `--help --all` and `list --all` expand the compact views. Piped output keeps the full reference.

[Full CLI options, Blueprints, project config, and GitHub Action docs](https://github.com/fellyph/cms-playground/blob/main/docs/GETTING-STARTED.md)
