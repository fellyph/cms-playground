# GitHub Action (`action.yml`)

Use `@cms-playground`'s composite GitHub Action in your extension, plugin, or theme CI workflow to boot Joomla, WordPress, Drupal, TYPO3, Kirby, or Laravel inside WebAssembly (`@php-wasm/node`) without configuring PHP, Apache/Nginx, or MySQL services.

## Quick Start

```yaml
name: Extension CI
on: [push, pull_request]

jobs:
  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7

      - id: cms
        uses: fellyph/cms-playground@v1
        with:
          cms: joomla
          auto-mount: true
          blueprint: ./.github/blueprint.json

      - name: Run Playwright smoke tests
        env:
          BASE_URL: ${{ steps.cms.outputs.url }}
          ADMIN_URL: ${{ steps.cms.outputs.admin-url }}
          ADMIN_USER: ${{ steps.cms.outputs.username }}
          ADMIN_PASS: ${{ steps.cms.outputs.password }}
        run: npx playwright test

      - name: Stop CMS Playground server
        if: always()
        run: kill "${{ steps.cms.outputs.pid }}" 2>/dev/null || true
```

## Headless Blueprint Mode

Run a Blueprint without keeping an HTTP server alive using `mode: run-blueprint`:

```yaml
- uses: fellyph/cms-playground@v1
  with:
    cms: wp
    mode: run-blueprint
    auto-mount: true
    blueprint: ./blueprint.json
```

## Inputs

| Input | Default | Description |
|---|---|---|
| `cms` | *(required)* | CMS adapter name or alias (`joomla`, `wp`, `wordpress`, `drupal`, `typo3`, `kirby`, `laravel`) |
| `version` | `''` | Optional CMS version (defaults to adapter latest) |
| `php` | `''` | Optional PHP version (`8.3`, `8.4`, `8.5`) |
| `blueprint` | `''` | Blueprint JSON file path or URL |
| `auto-mount` | `''` | `true` to auto-detect repo root, or a directory path |
| `mount` | `''` | Newline-separated `<host>:<vfs>` mounts applied after configure |
| `mount-before-install` | `''` | Newline-separated `<host>:<vfs>` mounts applied before configure |
| `site` | `''` | Existing local `--site` directory |
| `output` | `''` | Output `.zip` (`build-snapshot`) or directory (`publish-static`) |
| `mode` | `start` | Command mode (`start`, `run-blueprint`, `build-snapshot`, `publish-static`) |
| `port` | `'0'` | HTTP port for `start` mode (`0` selects an ephemeral free port) |
| `node-version` | `'24'` | Node.js version to set up |
| `cache` | `'true'` | Cache `~/.cache/cms-playground/<cms>` with `actions/cache` |

## Outputs

For [Laravel](LARAVEL.md), check `/up` at the returned URL. The admin URL, username, and password outputs are empty.

| Output | Description |
|---|---|
| `url` | Site HTTP URL in `start` mode (or publish URL in `publish-static`) |
| `admin-url` | Admin URL in `start` mode |
| `username` | Generated admin username |
| `password` | Generated admin password |
| `pid` | Background server PID in `start` mode |
| `json` | Raw `{ "data": ... }` JSON receipt from the CLI |
