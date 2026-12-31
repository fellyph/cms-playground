# Laravel in CMS Playground

Start a fresh application with SQLite, preview local routes and Blade views, or run Artisan in PHP-WASM. The default is Laravel 13 on PHP 8.4. Use `--laravel=12` for Laravel 12. Both versions work with PHP 8.3, 8.4 and 8.5.

## Start a temporary application

```bash
npx @cms-playground/cli start --laravel --port=0
```

Open the printed URL for the welcome page or visit `/up` for the health check. Press Ctrl+C to stop the server. Laravel has no built-in admin account, so omit `--login`.

The first run downloads a checksum-verified Composer PHAR and runs [Composer create-project](https://getcomposer.org/doc/03-cli.md#create-project) for the [official Laravel application](https://github.com/laravel/laravel) in WebAssembly. It needs network access to Composer, Packagist and GitHub. It skips Composer plugins, scripts and development dependencies. The CLI caches the clean application with its dependencies under the Laravel cache directory. Use `cache clear --laravel` to refresh it.

Each fresh site gets a new `APP_KEY`, a local `.env` and `database/database.sqlite`. The CLI runs the [initial migrations](https://laravel.com/docs/13.x/installation#databases-and-migrations). Routes go through [public/index.php](https://laravel.com/docs/13.x/deployment). The server blocks links to files outside `public/`, including the symlink created by `storage:link`. For public uploads, mount a dedicated assets directory at `/var/www/html/public/storage`.

## Check a route or run Artisan

```bash
npx @cms-playground/cli fetch /up --laravel --verify-status=200 --fail-on-php-error --summary
npx @cms-playground/cli cli --laravel -- route:list
npx @cms-playground/cli cli --laravel=12 --php=8.3 -- migrate:status
```

Pass Artisan arguments after `--`. Each command above starts a separate app. With MCP, pass the same playground ID to `run_cms_cli` and `fetch_page` to check the effect of a command on a running server. For setup in a single run, use the [runArtisan Blueprint step](BLUEPRINTS.md#laravel-steps-for---laravel).

## Keep a project between runs

Use a new directory for the first command. **`--reset` erases the selected directory before installation.** Omit it on subsequent runs. Stop the server before running another CLI process on the same directory.

```bash
npx @cms-playground/cli cli --laravel --site=./demo --reset -- migrate:status
npx @cms-playground/cli cli --laravel --site=./demo -- make:controller HelloController
npx @cms-playground/cli start --laravel --site=./demo
```

For an existing app, point `--site` at its root. Prepare compatible Composer dependencies, an application key, the database and any Vite assets first. The CLI preserves existing configuration and leaves pending migrations for you to run. Use paths that resolve in PHP-WASM, where the application root is `/var/www/html`. For SQLite, omit `DB_DATABASE` to use the standard file. Clear any cached configuration that contains absolute paths from your host.

## Preview local source files

```bash
npx @cms-playground/cli start --laravel --auto-mount=./my-app --dry-run
npx @cms-playground/cli start --laravel --auto-mount=./my-app
```

The adapter looks for `artisan` and a `laravel/framework` dependency in `composer.json`. It mounts the available `app`, `config`, `lang`, `public`, `resources`, `routes`, `database/factories`, `database/migrations` and `database/seeders` directories after setup. These mounts are writable. The sandbox keeps its own dependencies, bootstrap, key and database. Use `--site` for projects that need their own bootstrap or extra packages.

## Export and restore

`publish-static` crawls rendered pages and assets. `build-snapshot` saves the whole application, including `.env` and SQLite. Keep that archive private.

Experimental [remote sync](GETTING-STARTED.md#experimental-remote-sync) tracks application code, public assets, SQLite and `storage/app`. It omits `.env`, installed dependencies, logs and compiled caches. A fresh remote boot uses the stock dependencies for the selected Laravel major and generates a new key. Data encrypted with the original key needs that key to be readable.
