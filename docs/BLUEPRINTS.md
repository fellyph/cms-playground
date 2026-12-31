# Blueprints

A **Blueprint** is a JSON file describing how to configure a CMS playground automatically after boot. Blueprints combine **core steps** (available for every CMS) with **adapter-specific steps** (for Joomla or WordPress).

Blueprints can be run with `start` (interactive server), `run-blueprint` (headless CI/automation), or `build-snapshot` (export a `.zip` after running):

```bash
npx @cms-playground/cli start --joomla --blueprint=./blueprint.json
npx @cms-playground/cli start --wp --blueprint=./wp-blueprint.json
npx @cms-playground/cli run-blueprint --joomla --blueprint=./blueprint.json
npx @cms-playground/cli build-snapshot --joomla --blueprint=./blueprint.json --output=./site.zip
```

---

## Schema Overview

```json
{
  "preferredVersions": {
    "php": "8.4",
    "joomla": "6.2"
  },
  "landingPage": "/administrator/",
  "steps": [
    { "step": "writeFile", "path": "hello.txt", "data": "Hello from Blueprint!" }
  ]
}
```

- `preferredVersions`: Optional default PHP and CMS versions (overridden by CLI flags like `--php` or `--joomla=5.4`).
- `landingPage`: Optional path printed as the landing URL.
- `steps`: Ordered list of steps executed sequentially inside PHP-WASM.

---

## Core Steps (All CMSs)

| Step | Properties | Description |
|---|---|---|
| `runPHP` | `code` | Runs PHP code with the working directory set to `/var/www/html` |
| `writeFile` | `path`, `data` | Writes a file relative to `/var/www/html` (creates parent folders automatically) |
| `mkdir` | `path` | Creates a directory relative to `/var/www/html` |
| `unzip` | `url`, `to?` | Downloads a `.zip` (relative to the Blueprint URL/path or absolute) and extracts it into `/var/www/html` (or `to`) |

---

## Joomla Steps (`--joomla`)

| Step | Properties | Description |
|---|---|---|
| `setGlobalConfig` | `values` | Updates properties in `configuration.php` |
| `runSql` | `sql` | Executes SQL statements against Joomla's database (supports `#__` table prefix) |
| `createArticle` | `title`, `introtext?`/`content?`, `fulltext?`, `alias?`, `catid?`, `state?`, `featured?`, `fields?` | Creates a `#__content` article with its `#__workflow_associations` row and optional `com_fields` values |

### Example: Joomla Blueprint

```json
{
  "preferredVersions": {
    "php": "8.4",
    "joomla": "6.2"
  },
  "landingPage": "/index.php",
  "steps": [
    {
      "step": "setGlobalConfig",
      "values": {
        "sitename": "My Joomla Demo",
        "debug": true
      }
    },
    {
      "step": "writeFile",
      "path": "robots-custom.txt",
      "data": "User-agent: *\nAllow: /\n"
    },
    {
      "step": "runSql",
      "sql": "SELECT COUNT(*) FROM #__users;"
    }
  ]
}
```

---

## WordPress Steps (`--wp`)

| Step | Properties | Description |
|---|---|---|
| `defineWpConfigConsts` | `consts` | Defines PHP constants in `wp-config.php` |
| `setSiteOption` | `option`, `value` | Calls `update_option($option, $value)` |
| `activatePlugin` | `pluginPath` | Calls `activate_plugin($pluginPath)` (e.g. `hello-dolly/hello.php`) |

### Example: WordPress Blueprint

```json
{
  "preferredVersions": {
    "php": "8.4",
    "wp": "latest"
  },
  "landingPage": "/wp-admin/",
  "steps": [
    {
      "step": "defineWpConfigConsts",
      "consts": {
        "WP_DEBUG": true
      }
    },
    {
      "step": "setSiteOption",
      "option": "blogname",
      "value": "My WordPress Demo"
    },
    {
      "step": "runPHP",
      "code": "file_put_contents('hello-wp.txt', 'ready');"
    }
  ]
}
```

## Drupal Steps (`--drupal`)

| Step | Properties | Description |
|---|---|---|
| `setSiteName` | `name` | Updates `system.site` `name` config and flushes caches |
| `enableModule` | `module` | Installs and enables a Drupal module by machine name |
| `setAdminTheme` | `theme` | Installs and activates an admin theme (`system.theme.admin`) and sets `node.settings.use_admin_theme = true` |
| `setFrontPage` | `path` | Updates `system.site` `page.front` (path starting with `/`) and flushes caches |
| `createNode` | `title`, `type?`, `body?`, `status?`, `promote?`, `setFrontPage?` | Creates a Drupal node entity (auto-creating the content type and `body` field if needed) |

### Example: Drupal Blueprint

The adapter defaults to Drupal 11.4.13. Its installer expects `autoload.php` at the site root. Drupal 12 moves the entry point under `web/` and requires PHP 8.5, so use Drupal 11 with this adapter.

```json
{
  "preferredVersions": {
    "php": "8.4",
    "drupal": "11.4.13"
  },
  "steps": [
    {
      "step": "setSiteName",
      "name": "My Drupal Demo"
    }
  ]
}
```

---

## TYPO3 Steps (`--typo3`)

| Step | Properties | Description |
|---|---|---|
| `setSiteName` | `name` | Updates `SYS.sitename` in `typo3conf/system/settings.php` |
| `runSql` | `sql` | Executes SQL statements against TYPO3's configured SQLite database |
| `createStarterSite` | `title?`, `siteName?`, `header?`, `bodytext?`, `identifier?` | Seeds a root page (`is_siteroot = 1`), `typo3conf/sites/<id>/config.yaml`, root TypoScript template, and optional `tt_content` record so `/` renders |
| `createPage` | `title`, `pid?`, `slug?`, `doktype?`, `isSiteroot?` | Inserts a page record into TYPO3's `pages` table |
| `createContent` | `header`, `bodytext?`, `pid?`, `ctype?`, `colPos?` | Inserts a content element into TYPO3's `tt_content` table |

### Example: TYPO3 Blueprint

```json
{
  "preferredVersions": {
    "php": "8.4",
    "typo3": "13"
  },
  "steps": [
    {
      "step": "setSiteName",
      "name": "My TYPO3 Demo"
    },
    {
      "step": "runSql",
      "sql": "SELECT COUNT(*) FROM pages;"
    }
  ]
}
```

---

## Kirby Steps (`--kirby`)

| Step | Properties | Description |
|---|---|---|
| `setSiteTitle` | `title` | Updates `Title:` in `content/site.txt` |
| `createPage` | `slug`, `title`, `template`, `content` | Creates a flat-file page in `content/<slug>/<template>.txt` |

### Example: Kirby Blueprint

```json
{
  "preferredVersions": {
    "php": "8.4",
    "kirby": "latest"
  },
  "steps": [
    {
      "step": "setSiteTitle",
      "title": "My Kirby Demo"
    },
    {
      "step": "createPage",
      "slug": "welcome",
      "title": "Welcome",
      "template": "default"
    }
  ]
}
```

---

## Laravel steps for `--laravel`

Use `runArtisan` with a non-empty `command` string. The step runs non-interactively in the current Laravel application and fails the Blueprint if the command fails. Write files relative to the application root. Only files under `public/` are directly accessible over HTTP.

```json
{
  "preferredVersions": { "laravel": "13", "php": "8.4" },
  "landingPage": "/",
  "steps": [
    { "step": "runArtisan", "command": "migrate:status" },
    { "step": "writeFile", "path": "resources/views/welcome.blade.php", "data": "<h1>Laravel {{ app()->version() }}</h1>" },
    { "step": "writeFile", "path": "public/ready.txt", "data": "ready" }
  ]
}
```

## CMS-Specific Pitfalls & Admin Content Recipes

For CMS-specific gotchas when seeding Admin-editable content (Joomla `#__workflow_associations` and `com_fields`, Drupal `page.front` and `EntityFormDisplay` widgets, TYPO3 randomized SQLite paths and password policy, WordPress `show_in_rest` post meta), see [CMS-Specific Pitfalls & Admin Content Recipes](../packages/cli/skills/cms-playground/references/blueprints.md#cms-specific-pitfalls--admin-content-recipes) in the bundled agent skill reference.
