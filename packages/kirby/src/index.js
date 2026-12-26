// Kirby CMS adapter for @cms-playground.
// Downloads official Kirby Starterkit (flat-file, zero DB) and creates a Panel admin account inside PHP-WASM.

import metadata from './metadata.js';
import { existsSync, readFileSync } from 'node:fs';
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
  toCookieHeader,
} from '@cms-playground/core';

const KIRBY_VERSION_RE = /^(latest|default|[0-9]+(\.[0-9]+)*(-[a-zA-Z0-9.]+)?)$/;

export function validateKirbyVersion(version) {
  if (!version || version === 'latest' || version === 'default') {
    return 'latest';
  }

  const normalized = String(version).replace(/^v/i, '');

  if (!KIRBY_VERSION_RE.test(normalized)) {
    throw new Error(`Invalid Kirby version "${version}". Expected "latest" or a tag like "5.6.4".`);
  }

  return normalized;
}

export function kirbyDownloadUrl(version) {
  const resolved = validateKirbyVersion(version);

  if (resolved === 'latest') {
    return 'https://github.com/getkirby/starterkit/archive/refs/heads/main.zip';
  }

  return `https://github.com/getkirby/starterkit/archive/refs/tags/${resolved}.zip`;
}

const blueprintSteps = {
  async setSiteTitle({ title }, context) {
    await runPhpWithData(
      context.php,
      { title: String(title ?? '') },
      `
      $file = ${phpSingleQuote(context.documentRoot)} . '/content/site.txt';
      $content = file_exists($file) ? file_get_contents($file) : '';
      $title = str_replace(["\\r", "\\n"], ' ', $data['title']);
      if (preg_match('/^Title\\s*:.*$/mi', $content)) {
          $content = preg_replace_callback(
              '/^Title\\s*:.*$/mi',
              fn () => 'Title: ' . $title,
              $content,
              1
          );
      } else {
          $content = "Title: " . $title . "\\n\\n----\\n\\n" . ltrim($content);
      }
      @mkdir(dirname($file), 0777, true);
      file_put_contents($file, $content);
      `
    );
  },

  async createPage({ slug, title, template = 'default', content = {} }, context) {
    const cleanSlug = String(slug ?? '').replace(/^\/+|\/+$/g, '');
    if (!slug || !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(cleanSlug)) {
      throw new Error(`Invalid Kirby page slug "${slug}"`);
    }

    if (!/^[a-zA-Z0-9_-]+$/.test(String(template))) {
      throw new Error(`Invalid Kirby template name "${template}"`);
    }

    await runPhpWithData(
      context.php,
      { slug: cleanSlug, title: String(title ?? slug), template, content },
      `
      $dir = ${phpSingleQuote(context.documentRoot)} . '/content/' . $data['slug'];
      @mkdir($dir, 0777, true);
      $fields = array_merge(['Title' => $data['title']], is_array($data['content']) ? $data['content'] : []);
      $chunks = [];
      foreach ($fields as $key => $val) {
          $chunks[] = ucfirst((string) $key) . ': ' . (string) $val;
      }
      file_put_contents($dir . '/' . $data['template'] . '.txt', implode("\\n\\n----\\n\\n", $chunks) . "\\n");
      `
    );
  },
};

async function updateSiteUrl(php, documentRoot, url, { preparedUrl, onlyLocal = false } = {}) {
  const cleanUrl = url.replace(/\/+$/, '');
  const cleanPrepared = (preparedUrl ?? '').replace(/\/+$/, '');

  if (cleanUrl !== cleanPrepared) {
    const configPath = `${documentRoot}/site/config/config.php`;
    if (php.fileExists(configPath)) {
      const current = php.readFileAsText(configPath);
      const urlLit = phpSingleQuote(cleanUrl);
      const savedUrl = current.match(/'url'\s*=>\s*'([^']*)'/)?.[1];
      if (onlyLocal && !isLocalSiteUrl(savedUrl)) return;
      if (savedUrl !== undefined) {
        php.writeFile(configPath, current.replace(/'url'\s*=>\s*'[^']*'/, () => `'url' => ${urlLit}`));
      } else {
        await runPhpCode(
          php,
          `
          $configFile = ${phpSingleQuote(configPath)};
          $config = require $configFile;
          if (!is_array($config)) { $config = []; }
          $config['url'] = ${urlLit};
          file_put_contents($configFile, "<?php\\nreturn " . var_export($config, true) . ";\\n");
          `
        );
      }
    }
  }
}

export const kirbyAdapter = {
  ...metadata,
  phpExtensions: ['intl'],
  statePaths: DEFAULT_CMS_STATE_PATHS.kirby,
  staticExport: {
    exclude: ['/panel', '/api'],
  },
  blueprintSteps,
  blueprintStepSchemas: {
    setSiteTitle: {
      requiredFields: ['title'],
      optionalFields: [],
      description: 'Update the Kirby site title',
    },
    createPage: {
      requiredFields: ['slug'],
      optionalFields: ['title', 'template', 'content'],
      description: 'Create a flat-file Kirby page',
    },
  },

  async resolvePreparedHint({ version, cacheDir }) {
    const resolvedVersion = validateKirbyVersion(version);
    const zipPath = join(cacheDir, `kirby-starterkit-${resolvedVersion}.zip`);
    const fingerprint = fingerprintFiles([zipPath]);
    if (!fingerprint) {
      return null;
    }
    return {
      version: resolvedVersion,
      fingerprint,
      bundleMeta: { version: resolvedVersion },
    };
  },

  async reconfigurePrepared({ php, documentRoot, url, preparedUrl, password, preparedCredentials }) {
    await updateSiteUrl(php, documentRoot, url, { preparedUrl });

    if (!preparedCredentials?.password) {
      await runPhpWithData(
        php,
        { password },
        `
        $hash = password_hash($data['password'], PASSWORD_BCRYPT, ['cost' => 4]);
        foreach (glob(${phpSingleQuote(`${documentRoot}/site/accounts/*/.htpasswd`)}) ?: [] as $htpasswd) {
            file_put_contents($htpasswd, $hash);
        }
        `
      );
    }

    return {
      username: preparedCredentials?.username ?? 'admin@example.com',
      password: preparedCredentials?.password ?? password,
    };
  },

  async resolveBundle({ version, cacheDir, log }) {
    const resolvedVersion = validateKirbyVersion(version);
    const url = kirbyDownloadUrl(resolvedVersion);
    const zipPath = join(cacheDir, `kirby-starterkit-${resolvedVersion}.zip`);
    const zipBytes = await fetchCachedBytes(url, zipPath, { log });

    return {
      version: resolvedVersion,
      zipBytes,
      extractTo: '/tmp/kirby-extract',
    };
  },

  async configure({ php, documentRoot, url, password, site, remote, log }) {
    if (site) {
      // A local site can define its own URL. Replace only the one saved by a run on another port.
      await updateSiteUrl(php, documentRoot, url, { onlyLocal: !remote });
    }

    if (!site && php.fileExists('/tmp/kirby-extract')) {
      await moveDirectoryContents(php, '/tmp/kirby-extract', documentRoot, { unwrapSingleDir: true });
    }

    if (!site) {
      log?.('Configuring Kirby URL and Panel admin account...');
      await runPhpWithData(
        php,
        { root: documentRoot, url, password },
        `
        $configFile = $data['root'] . '/site/config/config.php';
        $config = file_exists($configFile) ? (require $configFile) : [];
        if (!is_array($config)) {
            $config = [];
        }
        $config['url'] = rtrim($data['url'], '/');
        @mkdir(dirname($configFile), 0777, true);
        file_put_contents($configFile, "<?php\\nreturn " . var_export($config, true) . ";\\n");

        require_once $data['root'] . '/kirby/bootstrap.php';
        $kirby = new Kirby\\Cms\\App(['roots' => ['index' => $data['root']]]);
        if ($kirby->users()->count() === 0) {
            $kirby->impersonate('kirby');
            $kirby->users()->create([
                'email'    => 'admin@example.com',
                'name'     => 'Admin',
                'password' => $data['password'],
                'role'     => 'admin',
            ]);
        }
        `
      );
    }

    return {
      username: 'admin@example.com',
      password: site ? '(unchanged)' : password,
    };
  },

  getFileNotFoundAction: routeToIndexPhp,

  detectAutoMount: detectKirbyAutoMount,

  async autoLogin({ dispatch, url, username, password }) {
    const { host } = new URL(url);
    const cookies = new Map();
    const send = async (request) => {
      const response = await dispatch({
        ...request,
        headers: {
          host,
          ...request.headers,
          ...(cookies.size > 0 && { cookie: toCookieHeader([...cookies.values()]) }),
        },
      });
      for (const line of extractSetCookies(response.headers)) {
        cookies.set(line.split('=', 1)[0].trim(), line);
      }
      return response;
    };

    // Kirby redirects after it publishes the Panel assets, and Kirby 6 also redirects to the login method.
    let form = await send({ url: '/panel/login', method: 'GET' });
    for (let redirects = 0; redirects < 5 && form.headers?.location; redirects += 1) {
      const { pathname, search } = new URL([form.headers.location].flat()[0], url);
      form = await send({ url: pathname + search, method: 'GET' });
    }

    const html = Buffer.from(form.body ?? []).toString('utf8');
    const csrf = html.match(/"csrf"\s*:\s*"([^"]+)"/i) ?? html.match(/name=["']csrf["'][^>]*value=["']([^"']+)["']/i);

    // If Kirby rejects the login, /panel shows the login form.
    await send({
      url: '/api/auth/login',
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(csrf && { 'x-csrf': csrf[1] }) },
      body: Buffer.from(JSON.stringify({ email: username, password, long: false }), 'utf8'),
    });

    return { status: 302, location: '/panel', cookies: [...cookies.values()] };
  },
};

/**
 * Inspects a host directory for a Kirby plugin, site/ directory, or content/ directory.
 */
export function detectKirbyAutoMount(dir) {
  const absDir = resolve(dir);

  if (!existsSync(absDir)) {
    return null;
  }

  const slug = basename(absDir);

  // 1. Kirby Plugin: composer.json with type "kirby-plugin" or index.php calling Kirby::plugin(...)
  const composerPath = join(absDir, 'composer.json');
  const indexPath = join(absDir, 'index.php');

  if (existsSync(composerPath)) {
    try {
      const composer = JSON.parse(readFileSync(composerPath, 'utf8'));
      if (composer?.type === 'kirby-plugin') {
        return {
          kind: 'kirby-plugin',
          slug,
          mounts: [{ hostPath: absDir, vfsPath: `${DOCUMENT_ROOT}/site/plugins/${slug}` }],
        };
      }
    } catch {}
  }

  if (existsSync(indexPath)) {
    const content = readFileSync(indexPath, 'utf8').slice(0, 8192);
    if (/Kirby\s*::\s*plugin\s*\(/i.test(content)) {
      return {
        kind: 'kirby-plugin',
        slug,
        mounts: [{ hostPath: absDir, vfsPath: `${DOCUMENT_ROOT}/site/plugins/${slug}` }],
      };
    }
  }

  // 2. Kirby content/ directory (contains site.txt)
  if (existsSync(join(absDir, 'site.txt'))) {
    return {
      kind: 'kirby-content',
      slug,
      mounts: [{ hostPath: absDir, vfsPath: `${DOCUMENT_ROOT}/content` }],
    };
  }

  // 3. Kirby site/ directory (contains config/ and templates/ or blueprints/ or plugins/)
  if (
    existsSync(join(absDir, 'config')) &&
    (existsSync(join(absDir, 'templates')) || existsSync(join(absDir, 'blueprints')) || existsSync(join(absDir, 'plugins')))
  ) {
    return {
      kind: 'kirby-site',
      slug,
      mounts: [{ hostPath: absDir, vfsPath: `${DOCUMENT_ROOT}/site` }],
    };
  }

  return null;
}
