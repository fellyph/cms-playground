// WordPress adapter for @cms-playground.
// Downloads official WordPress + WordPress/sqlite-database-integration and installs on SQLite inside PHP-WASM.

import metadata from './metadata.js';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  DEFAULT_CMS_STATE_PATHS,
  DOCUMENT_ROOT,
  extractSetCookies,
  fetchCachedBytes,
  fingerprintFiles,
  isLocalSiteUrl,
  moveDirectoryContents,
  phpSingleQuote,
  routeToIndexPhp,
  runPhpCode,
  runPhpWithData,
  unpackZip,
} from '@cms-playground/core';

const WP_SQLITE_PLUGIN_URL = 'https://downloads.wordpress.org/plugin/sqlite-database-integration.latest-stable.zip';
const WP_VERSION_RE = /^(latest|default|[0-9]+(\.[0-9]+)*(-[a-zA-Z0-9.]+)?)$/;

export function validateWpVersion(version) {
  if (!version || version === 'latest' || version === 'default') {
    return 'latest';
  }

  const normalized = String(version);

  if (!WP_VERSION_RE.test(normalized)) {
    throw new Error(`Invalid WordPress version "${version}". Expected "latest" or a version number like "6.7.2".`);
  }

  return normalized;
}

export function wpDownloadUrl(version) {
  const resolved = validateWpVersion(version);

  if (resolved === 'latest') {
    return 'https://wordpress.org/latest.zip';
  }

  return `https://wordpress.org/wordpress-${resolved}.zip`;
}

async function activatePlugin(php, documentRoot, pluginPath) {
  await runPhpCode(
    php,
    `
    require_once ${phpSingleQuote(documentRoot)} . '/wp-load.php';
    require_once ABSPATH . 'wp-admin/includes/plugin.php';
    $result = activate_plugin(${phpSingleQuote(pluginPath)});
    if (is_wp_error($result)) {
        throw new RuntimeException($result->get_error_message());
    }
    `
  );
}

/**
 * Runs PHP with `$data` and the `$_SERVER` values WordPress reads to learn the site's own URL.
 */
async function runAsSiteRequest(php, data, code) {
  await runPhpWithData(
    php,
    data,
    `
    $parts = parse_url($data['url']);
    $host = $parts['host'] ?? '127.0.0.1';
    $scheme = strtolower($parts['scheme'] ?? 'http');
    $port = $parts['port'] ?? null;
    $_SERVER['HTTP_HOST'] = $port !== null ? ($host . ':' . $port) : $host;
    $_SERVER['REQUEST_URI'] = '/';
    $_SERVER['SERVER_NAME'] = $host;
    $_SERVER['SERVER_PORT'] = (string) ($port ?? ($scheme === 'https' ? 443 : 80));
    ${code}
    `
  );
}

const blueprintSteps = {
  async defineWpConfigConsts({ consts }, context) {
    await runPhpWithData(
      context.php,
      consts ?? {},
      `
      $file = ${phpSingleQuote(context.documentRoot)} . '/wp-config.php';
      $content = file_get_contents($file);
      $snippet = '';
      foreach ($data as $name => $value) {
          $snippet .= "if (!defined(" . var_export($name, true) . ")) { define(" . var_export($name, true) . ", " . var_export($value, true) . "); }\\n";
      }
      $content = preg_replace_callback(
          '/<\\?php\\s*/',
          function () use ($snippet) {
              return "<?php\\n" . $snippet;
          },
          $content,
          1
      );
      file_put_contents($file, $content);
      `
    );
  },

  async setSiteOption({ option, value }, context) {
    await runPhpWithData(
      context.php,
      { option, value },
      `
      require_once ${phpSingleQuote(context.documentRoot)} . '/wp-load.php';
      update_option($data['option'], $data['value']);
      `
    );
  },

  async activatePlugin({ pluginPath }, context) {
    await activatePlugin(context.php, context.documentRoot, pluginPath);
  },
};

const blueprintStepSchemas = Object.freeze({
  defineWpConfigConsts: Object.freeze({
    requiredFields: ['consts'],
    optionalFields: [],
    description: 'Define PHP constants in wp-config.php',
  }),
  setSiteOption: Object.freeze({
    requiredFields: ['option', 'value'],
    optionalFields: [],
    description: 'Update a WordPress site option via update_option()',
  }),
  activatePlugin: Object.freeze({
    requiredFields: ['pluginPath'],
    optionalFields: [],
    description: 'Activate a WordPress plugin by its relative plugin file path',
  }),
});

function updateSiteUrl(php, documentRoot, url, { onlyLocal = false } = {}) {
  const configPath = `${documentRoot}/wp-config.php`;
  if (!php.fileExists(configPath)) return;

  const current = php.readFileAsText(configPath);
  let updated = current;
  for (const name of ['WP_HOME', 'WP_SITEURL']) {
    updated = updated.replace(
      new RegExp(`define\\(\\s*['"]${name}['"]\\s*,\\s*([^)]+)\\);`),
      (line, value) =>
        onlyLocal && !isLocalSiteUrl(value.trim().slice(1, -1)) ? line : `define('${name}', ${phpSingleQuote(url)});`
    );
  }
  if (updated !== current) php.writeFile(configPath, updated);
}

export const wordpressAdapter = {
  ...metadata,
  statePaths: DEFAULT_CMS_STATE_PATHS.wp,
  staticExport: {
    exclude: [
      '/wp-admin',
      '/wp-login.php',
      '/wp-json',
      '/xmlrpc.php',
      '/wp-cron.php',
      '/wp-comments-post.php',
      '/wp-includes/wlwmanifest.xml',
      '/wp-trackback.php',
    ],
    optionalSeeds: ['/wp-sitemap.xml'],
  },
  blueprintSteps,
  blueprintStepSchemas,

  async resolvePreparedHint({ version, cacheDir }) {
    const resolvedVersion = validateWpVersion(version);
    const wpZipPath = join(cacheDir, `wordpress-${resolvedVersion}.zip`);
    const sqliteZipPath = join(cacheDir, 'sqlite-database-integration.zip');
    const baseFingerprint = fingerprintFiles([wpZipPath, sqliteZipPath]);
    if (!baseFingerprint) {
      return null;
    }
    return {
      version: resolvedVersion,
      fingerprint: `${baseFingerprint}|wp-permalinks-v1`,
      bundleMeta: { version: resolvedVersion },
    };
  },

  async reconfigurePrepared({ php, documentRoot, url, preparedUrl, password, preparedCredentials }) {
    if (url !== preparedUrl) updateSiteUrl(php, documentRoot, url);

    if (!preparedCredentials?.password) {
      // Newer versions of the SQLite plugin keep the database in a directory with a random name.
      await runPhpWithData(
        php,
        { dir: `${documentRoot}/wp-content/database`, url, password },
        `
        $files = array_merge(glob($data['dir'] . '/.ht.sqlite') ?: [], glob($data['dir'] . '/.ht.*/.ht.sqlite') ?: []);
        foreach ($files as $file) {
            $db = new PDO('sqlite:' . $file);
            $stmt = $db->prepare("UPDATE wp_options SET option_value = ? WHERE option_name IN ('siteurl', 'home')");
            $stmt->execute([$data['url']]);
            $stmt = $db->prepare("UPDATE wp_users SET user_pass = ? WHERE user_login = 'admin'");
            $stmt->execute([md5($data['password'])]);
        }
        `
      );
    }

    return {
      username: preparedCredentials?.username ?? 'admin',
      password: preparedCredentials?.password ?? password,
    };
  },

  async resolveBundle({ version, cacheDir, log }) {
    const resolvedVersion = validateWpVersion(version);
    const wpZipUrl = wpDownloadUrl(resolvedVersion);
    const wpZipPath = join(cacheDir, `wordpress-${resolvedVersion}.zip`);
    const sqliteZipPath = join(cacheDir, 'sqlite-database-integration.zip');

    const [zipBytes, sqliteZipBytes] = await Promise.all([
      fetchCachedBytes(wpZipUrl, wpZipPath, { log }),
      fetchCachedBytes(WP_SQLITE_PLUGIN_URL, sqliteZipPath, { log }),
    ]);

    return {
      version: resolvedVersion,
      zipBytes,
      // WordPress zip contains a top-level "wordpress/" folder; extract to /tmp and move in configure().
      extractTo: '/tmp/wp-extract',
      sqliteZipBytes,
    };
  },

  async configure({ php, documentRoot, url, password, site, remote, bundle, log }) {
    if (site) {
      // A local site can define its own URL. Replace only the one saved by a run on another port.
      updateSiteUrl(php, documentRoot, url, { onlyLocal: !remote });
    }

    // Move extracted /tmp/wp-extract/wordpress/* into documentRoot for fresh sites.
    if (!site && php.fileExists('/tmp/wp-extract/wordpress')) {
      await moveDirectoryContents(php, '/tmp/wp-extract', documentRoot, { unwrapSingleDir: true });
      php.rmdir('/tmp/wp-extract', { recursive: true });
    }

    // Install sqlite-database-integration plugin & wp-content/db.php drop-in.
    if (bundle?.sqliteZipBytes && !php.fileExists(`${documentRoot}/wp-content/db.php`)) {
      log?.('Installing SQLite database integration for WordPress...');
      await unpackZip(php, bundle.sqliteZipBytes, `${documentRoot}/wp-content/plugins`);
      await runPhpCode(
        php,
        `
        $root = ${phpSingleQuote(documentRoot)};
        $copy = $root . '/wp-content/plugins/sqlite-database-integration/db.copy';
        $dbPhp = file_get_contents($copy);
        $dbPhp = str_replace(
            ['{SQLITE_IMPLEMENTATION_FOLDER_PATH}', '{SQLITE_PLUGIN}'],
            [$root . '/wp-content/plugins/sqlite-database-integration', 'sqlite-database-integration/load.php'],
            $dbPhp
        );
        file_put_contents($root . '/wp-content/db.php', $dbPhp);
        @mkdir($root . '/wp-content/database', 0777, true);
        `
      );
    }

    // Generate wp-config.php if missing, and point WP_HOME / WP_SITEURL at the local server URL.
    if (!php.fileExists(`${documentRoot}/wp-config.php`)) {
      const saltNames = [
        'AUTH_KEY',
        'SECURE_AUTH_KEY',
        'LOGGED_IN_KEY',
        'NONCE_KEY',
        'AUTH_SALT',
        'SECURE_AUTH_SALT',
        'LOGGED_IN_SALT',
        'NONCE_SALT',
      ];
      const salts = saltNames
        .map((name) => `define('${name}', ${phpSingleQuote(randomBytes(32).toString('hex'))});`)
        .join('\n');

      const wpConfig = `<?php
define('DB_NAME', 'wordpress');
define('DB_USER', 'root');
define('DB_PASSWORD', '');
define('DB_HOST', 'localhost');
define('DB_CHARSET', 'utf8');
define('DB_COLLATE', '');
${salts}
define('WP_HOME', ${phpSingleQuote(url)});
define('WP_SITEURL', ${phpSingleQuote(url)});
define('WP_DEBUG', false);
define('DISABLE_WP_CRON', true);
$table_prefix = 'wp_';
if (!defined('ABSPATH')) {
    define('ABSPATH', __DIR__ . '/');
}
require_once ABSPATH . 'wp-settings.php';
`;
      php.writeFile(`${documentRoot}/wp-config.php`, wpConfig);
    }

    // Run WordPress installer if not yet installed.
    if (!site) {
      log?.('Installing WordPress database...');
      await runAsSiteRequest(
        php,
        { url, password, root: documentRoot },
        `
        define('WP_INSTALLING', true);
        require_once $data['root'] . '/wp-load.php';
        require_once ABSPATH . 'wp-admin/includes/upgrade.php';
        if (!is_blog_installed()) {
            wp_install('WordPress Playground', 'admin', 'admin@example.com', true, '', $data['password']);
        }
        `
      );

      // Enable pretty permalinks so /wp-json/* REST endpoints and clean post URLs work out of the box.
      await runAsSiteRequest(
        php,
        { url, root: documentRoot },
        `
        require_once $data['root'] . '/wp-load.php';
        global $wp_rewrite;
        if (function_exists('get_option') && isset($wp_rewrite) && is_object($wp_rewrite) && get_option('permalink_structure') === '') {
            $wp_rewrite->set_permalink_structure('/%postname%/');
            $wp_rewrite->flush_rules(false);
        }
        `
      );
    }

    return { username: 'admin', password: site ? '(unchanged)' : password };
  },

  getFileNotFoundAction: routeToIndexPhp,

  detectAutoMount: detectWordPressAutoMount,

  async autoLogin({ dispatch, url, username, password }) {
    const host = new URL(url).host;
    const params = new URLSearchParams({
      log: username,
      pwd: password,
      'wp-submit': 'Log In',
      redirect_to: `${url}/wp-admin/`,
      testcookie: '1',
    });

    const postRes = await dispatch({
      url: '/wp-login.php',
      method: 'POST',
      headers: {
        host,
        'content-type': 'application/x-www-form-urlencoded',
        cookie: 'wordpress_test_cookie=WP%20Cookie%20check',
      },
      body: Buffer.from(params.toString(), 'utf8'),
    });

    const location =
      (Array.isArray(postRes.headers?.location) ? postRes.headers.location[0] : postRes.headers?.location) ??
      '/wp-admin/';

    return {
      status: 302,
      location,
      cookies: extractSetCookies(postRes.headers),
    };
  },
};

/**
 * Inspects a host directory for a WordPress theme (style.css), plugin (Plugin Name header),
 * or wp-content directory and returns mount + postMount activation instructions.
 */
export function detectWordPressAutoMount(dir) {
  const absDir = resolve(dir);

  if (!existsSync(absDir)) {
    return null;
  }

  const slug = basename(absDir);

  // 1. WordPress Theme: style.css with "Theme Name:" header
  const styleCss = join(absDir, 'style.css');

  if (existsSync(styleCss)) {
    const header = readFileSync(styleCss, 'utf8').slice(0, 8192);

    if (/^\s*(?:\*\s*)?Theme Name\s*:/im.test(header)) {
      return {
        kind: 'wp-theme',
        slug,
        mounts: [{ hostPath: absDir, vfsPath: `${DOCUMENT_ROOT}/wp-content/themes/${slug}` }],
        async postMount({ php, documentRoot, log }) {
          log?.(`Switching WordPress theme to "${slug}"...`);
          await runPhpCode(
            php,
            `
            require_once ${phpSingleQuote(documentRoot)} . '/wp-load.php';
            switch_theme(${phpSingleQuote(slug)});
            `
          );
        },
      };
    }
  }

  // 2. WordPress Plugin: top-level .php file with "Plugin Name:" header
  const phpFiles = readdirSync(absDir).filter((name) => name.toLowerCase().endsWith('.php'));

  for (const phpFile of phpFiles) {
    const header = readFileSync(join(absDir, phpFile), 'utf8').slice(0, 8192);

    if (/^\s*(?:\*\s*)?Plugin Name\s*:/im.test(header)) {
      const pluginPath = `${slug}/${phpFile}`;

      return {
        kind: 'wp-plugin',
        slug,
        pluginFile: phpFile,
        mounts: [{ hostPath: absDir, vfsPath: `${DOCUMENT_ROOT}/wp-content/plugins/${slug}` }],
        async postMount({ php, documentRoot, log }) {
          log?.(`Activating WordPress plugin "${pluginPath}"...`);
          await activatePlugin(php, documentRoot, pluginPath);
        },
      };
    }
  }

  // 3. wp-content directory (contains plugins/ or themes/)
  if (existsSync(join(absDir, 'plugins')) || existsSync(join(absDir, 'themes'))) {
    return {
      kind: 'wp-content',
      slug,
      mounts: [{ hostPath: absDir, vfsPath: `${DOCUMENT_ROOT}/wp-content` }],
    };
  }

  return null;
}
