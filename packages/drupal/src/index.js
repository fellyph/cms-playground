// Drupal adapter for @cms-playground.
// Downloads official Drupal core zip and installs programmatically on SQLite inside PHP-WASM.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  DOCUMENT_ROOT,
  extractSetCookies,
  fetchCachedBytes,
  fingerprintFiles,
  moveDirectoryContents,
  phpSingleQuote,
  runPhpCode,
  toCookieHeader,
} from '@cms-playground/core';

const DRUPAL_VERSION_RE = /^(latest|default|[0-9]+(\.[0-9]+)*(-[a-zA-Z0-9.]+)?)$/;

export function validateDrupalVersion(version) {
  if (!version || version === 'latest' || version === 'default') {
    return 'latest';
  }

  const normalized = String(version).replace(/^v/i, '');

  if (!DRUPAL_VERSION_RE.test(normalized)) {
    throw new Error(`Invalid Drupal version "${version}". Expected "latest" or a version number like "11.4.13".`);
  }

  return normalized;
}

export function drupalDownloadUrl(version) {
  const resolved = validateDrupalVersion(version);

  if (resolved === 'latest') {
    return 'https://www.drupal.org/download-latest/zip';
  }

  return `https://ftp.drupal.org/files/projects/drupal-${resolved}.zip`;
}

function drupalBootstrapSnippet(rootExpr) {
  return `
    $root = ${rootExpr};
    chdir($root);
    $autoloader = require $root . '/autoload.php';
    $request = Symfony\\Component\\HttpFoundation\\Request::create('/');
    $kernel = Drupal\\Core\\DrupalKernel::createFromRequest($request, $autoloader, 'prod');
    $kernel->boot();
    $kernel->preHandle($request);
  `;
}

const blueprintSteps = {
  async setSiteName({ name }, context) {
    context.php.writeFile('/tmp/drupal-sitename.json', JSON.stringify({ name: String(name ?? '') }));
    await runPhpCode(
      context.php,
      `
      $data = json_decode(file_get_contents('/tmp/drupal-sitename.json'), true);
      unlink('/tmp/drupal-sitename.json');
      ${drupalBootstrapSnippet(phpSingleQuote(context.documentRoot))}
      \\Drupal::configFactory()->getEditable('system.site')->set('name', $data['name'])->save();
      drupal_flush_all_caches();
      `
    );
  },

  async enableModule({ module }, context) {
    if (!module || !/^[a-z][a-z0-9_]*$/i.test(String(module))) {
      throw new Error(`Invalid Drupal module machine name "${module}"`);
    }

    await runPhpCode(
      context.php,
      `
      ${drupalBootstrapSnippet(phpSingleQuote(context.documentRoot))}
      \\Drupal::service('module_installer')->install([${phpSingleQuote(String(module))}]);
      `
    );
  },

  async setAdminTheme({ theme }, context) {
    if (!theme || !/^[a-z][a-z0-9_]*$/i.test(String(theme))) {
      throw new Error(`Invalid Drupal theme machine name "${theme}"`);
    }

    const themeName = String(theme);
    await runPhpCode(
      context.php,
      `
      ${drupalBootstrapSnippet(phpSingleQuote(context.documentRoot))}
      \\Drupal::service('theme_installer')->install([${phpSingleQuote(themeName)}]);
      \\Drupal::configFactory()->getEditable('system.theme')->set('admin', ${phpSingleQuote(themeName)})->save();
      \\Drupal::configFactory()->getEditable('node.settings')->set('use_admin_theme', true)->save();
      drupal_flush_all_caches();
      `
    );
  },

  async setFrontPage({ path }, context) {
    const frontPath = String(path ?? '').trim();
    if (!frontPath || !frontPath.startsWith('/')) {
      throw new Error(`Invalid Drupal front page path "${path}". Expected a path starting with "/".`);
    }

    context.php.writeFile('/tmp/drupal-frontpage.json', JSON.stringify({ path: frontPath }));
    await runPhpCode(
      context.php,
      `
      $data = json_decode(file_get_contents('/tmp/drupal-frontpage.json'), true);
      unlink('/tmp/drupal-frontpage.json');
      ${drupalBootstrapSnippet(phpSingleQuote(context.documentRoot))}
      \\Drupal::configFactory()->getEditable('system.site')->set('page.front', $data['path'])->save();
      drupal_flush_all_caches();
      `
    );
  },

  async createNode(
    { title, type = 'page', body = '', status = 1, promote = 1, setFrontPage = false },
    context
  ) {
    if (!title || typeof title !== 'string' || !title.trim()) {
      throw new Error('Drupal createNode requires a non-empty "title"');
    }
    const bundle = String(type || 'page').trim();
    if (!/^[a-z][a-z0-9_]*$/i.test(bundle)) {
      throw new Error(`Invalid Drupal content type machine name "${type}"`);
    }

    context.php.writeFile(
      '/tmp/drupal-node.json',
      JSON.stringify({
        title: title.trim(),
        type: bundle,
        body: String(body ?? ''),
        status: status ? 1 : 0,
        promote: promote ? 1 : 0,
        setFrontPage: Boolean(setFrontPage),
      })
    );
    await runPhpCode(
      context.php,
      `
      $data = json_decode(file_get_contents('/tmp/drupal-node.json'), true);
      unlink('/tmp/drupal-node.json');
      ${drupalBootstrapSnippet(phpSingleQuote(context.documentRoot))}

      $bundle = $data['type'];
      $nodeType = \\Drupal\\node\\Entity\\NodeType::load($bundle);
      if (!$nodeType) {
          $label = ucwords(str_replace('_', ' ', $bundle));
          $nodeType = \\Drupal\\node\\Entity\\NodeType::create([
              'type' => $bundle,
              'name' => $label,
          ]);
          $nodeType->save();
      }

      if (!\\Drupal::moduleHandler()->moduleExists('field')) {
          \\Drupal::service('module_installer')->install(['field']);
      }

      $fieldStorage = \\Drupal\\field\\Entity\\FieldStorageConfig::loadByName('node', 'body');
      if (!$fieldStorage) {
          $fieldStorage = \\Drupal\\field\\Entity\\FieldStorageConfig::create([
              'field_name' => 'body',
              'entity_type' => 'node',
              'type' => 'string_long',
              'cardinality' => 1,
          ]);
          $fieldStorage->save();
      }

      $fieldConfig = \\Drupal\\field\\Entity\\FieldConfig::loadByName('node', $bundle, 'body');
      if (!$fieldConfig) {
          $fieldConfig = \\Drupal\\field\\Entity\\FieldConfig::create([
              'field_storage' => $fieldStorage,
              'bundle' => $bundle,
              'label' => 'Body',
          ]);
          $fieldConfig->save();

          $displayRepo = \\Drupal::service('entity_display.repository');
          $formDisplay = $displayRepo->getFormDisplay('node', $bundle, 'default');
          $formDisplay->setComponent('body', [
              'type' => 'string_textarea',
              'weight' => 10,
          ])->save();

          $viewDisplay = $displayRepo->getViewDisplay('node', $bundle, 'default');
          $viewDisplay->setComponent('body', [
              'type' => 'basic_string',
              'label' => 'hidden',
              'weight' => 10,
          ])->save();
      }

      $values = [
          'type' => $bundle,
          'title' => $data['title'],
          'uid' => 1,
          'status' => (int) $data['status'],
          'promote' => (int) $data['promote'],
      ];
      if ($data['body'] !== '') {
          $values['body'] = ['value' => $data['body']];
      }

      $node = \\Drupal\\node\\Entity\\Node::create($values);
      $node->save();

      if (!empty($data['setFrontPage'])) {
          \\Drupal::configFactory()->getEditable('system.site')->set('page.front', '/node/' . $node->id())->save();
      }
      drupal_flush_all_caches();
      `
    );
  },
};

export const drupalAdapter = {
  name: 'drupal',
  label: 'Drupal',
  aliases: ['drupal'],
  defaultPhp: '8.4',
  supportedPhp: ['8.3', '8.4', '8.5'],
  phpExtensions: ['intl'],
  defaultVersion: 'latest',
  adminPath: '/user/login',
  statePaths: ['sites/default/files', 'sites/default/settings.php'],
  staticExport: {
    exclude: ['/user', '/admin', '/core/install.php', '/node/add', '/batch'],
  },
  cliEntrypoint: null,
  blueprintSteps,
  blueprintStepSchemas: {
    setSiteName: {
      requiredFields: ['name'],
      optionalFields: [],
      description: 'Update the Drupal site name',
    },
    enableModule: {
      requiredFields: ['module'],
      optionalFields: [],
      description: 'Install and enable a Drupal module',
    },
    setAdminTheme: {
      requiredFields: ['theme'],
      optionalFields: [],
      description: 'Install and activate a Drupal admin theme (and enable node.settings.use_admin_theme)',
    },
    setFrontPage: {
      requiredFields: ['path'],
      optionalFields: [],
      description: 'Set system.site page.front to a path starting with "/"',
    },
    createNode: {
      requiredFields: ['title'],
      optionalFields: ['type', 'body', 'status', 'promote', 'setFrontPage'],
      description: 'Create a Drupal node entity (auto-creating the content type and body field if needed)',
    },
  },

  async resolvePreparedHint({ version, cacheDir }) {
    const resolvedVersion = validateDrupalVersion(version);
    const zipPath = join(cacheDir, `drupal-${resolvedVersion}.zip`);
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

  async reconfigurePrepared({ php, documentRoot, password, preparedCredentials }) {
    if (!preparedCredentials?.password) {
      const dbPath = `${documentRoot}/sites/default/files/.ht.sqlite`;
      if (php.fileExists(dbPath)) {
        await runPhpCode(
          php,
          `
          $db = new PDO('sqlite:' . ${phpSingleQuote(dbPath)});
          $stmt = $db->prepare('UPDATE users_field_data SET pass = ? WHERE uid = 1');
          $stmt->execute([password_hash(${phpSingleQuote(password)}, PASSWORD_BCRYPT, ['cost' => 4])]);
          `
        );
      }
    }

    return {
      username: preparedCredentials?.username ?? 'admin',
      password: preparedCredentials?.password ?? password,
    };
  },

  async resolveBundle({ version, cacheDir, log }) {
    const resolvedVersion = validateDrupalVersion(version);
    const url = drupalDownloadUrl(resolvedVersion);
    const zipPath = join(cacheDir, `drupal-${resolvedVersion}.zip`);
    const zipBytes = await fetchCachedBytes(url, zipPath, { log });

    return {
      version: resolvedVersion,
      zipBytes,
      extractTo: '/tmp/drupal-extract',
    };
  },

  async configure({ php, documentRoot, url, password, site, log }) {
    if (!site && php.fileExists('/tmp/drupal-extract')) {
      await moveDirectoryContents(php, '/tmp/drupal-extract', documentRoot, { unwrapSingleDir: true });
    }

    // PHP-WASM (Emscripten) does not implement POSIX ucontext/getcontext required by PHP Fibers.
    // Patch Drupal's Renderer.php to execute render contexts and placeholders synchronously.
    const rendererPath = `${documentRoot}/core/lib/Drupal/Core/Render/Renderer.php`;
    if (php.fileExists(rendererPath)) {
      let code = php.readFileAsText(rendererPath);
      if (code.includes('new \\Fiber(')) {
        code = code.replace(
          /\$fiber\s*=\s*new\s+\\Fiber\(static fn \(\) => \$callable\(\)\);[\s\S]*?\$result\s*=\s*\$fiber->getReturn\(\);/,
          () => '$result = $callable();'
        );
        code = code.replace(
          /\$fibers\s*=\s*\[\];[\s\S]*?\$iterations\+\+;\s*\}/,
          () =>
            `foreach ($elements['#attached']['placeholders'] as $placeholder => $placeholder_element) {\n` +
            `      if (isset($placeholder_element['#lazy_builder']) && $placeholder_element['#lazy_builder'][0] === 'Drupal\\\\Core\\\\Render\\\\Element\\\\StatusMessages::renderMessages') {\n` +
            `        $message_placeholders[] = $placeholder;\n` +
            `      } else {\n` +
            `        $markup = $this->doRenderPlaceholder($placeholder_element);\n` +
            `        $elements = $this->doReplacePlaceholder($placeholder, $markup, $elements, $placeholder_element);\n` +
            `      }\n` +
            `    }`
        );
        php.writeFile(rendererPath, code);
      }
    }

    if (!site && !php.fileExists(`${documentRoot}/sites/default/settings.php`)) {
      log?.('Installing Drupal on SQLite (minimal profile)...');
      php.writeFile('/tmp/drupal-install.json', JSON.stringify({ root: documentRoot, url, password }));
      await runPhpCode(
        php,
        `
        $cfg = json_decode(file_get_contents('/tmp/drupal-install.json'), true);
        unlink('/tmp/drupal-install.json');
        $root = $cfg['root'];
        $parsed = parse_url($cfg['url']);
        $host = $parsed['host'] ?? '127.0.0.1';
        $port = (string) ($parsed['port'] ?? 80);

        $_SERVER['HTTP_HOST'] = $host . ':' . $port;
        $_SERVER['SERVER_NAME'] = $host;
        $_SERVER['SERVER_PORT'] = $port;
        $_SERVER['REQUEST_URI'] = '/';
        $_SERVER['REQUEST_METHOD'] = 'GET';
        $_SERVER['SCRIPT_NAME'] = '/index.php';
        $_SERVER['SCRIPT_FILENAME'] = $root . '/index.php';
        $_SERVER['PHP_SELF'] = '/index.php';

        chdir($root);
        @mkdir($root . '/sites/default/files', 0777, true);
        $class_loader = require $root . '/autoload.php';
        require_once $root . '/core/includes/install.core.inc';

        $settings = [
            'parameters' => [
                'profile' => 'minimal',
                'langcode' => 'en',
            ],
            'forms' => [
                'install_settings_form' => [
                    'driver' => 'Drupal\\\\sqlite\\\\Driver\\\\Database\\\\sqlite',
                    'Drupal\\\\sqlite\\\\Driver\\\\Database\\\\sqlite' => [
                        'database' => 'sites/default/files/.ht.sqlite',
                    ],
                ],
                'install_configure_form' => [
                    'site_name' => 'Drupal Playground',
                    'site_mail' => 'admin@example.com',
                    'account' => [
                        'name' => 'admin',
                        'mail' => 'admin@example.com',
                        'pass' => [
                            'pass1' => $cfg['password'],
                            'pass2' => $cfg['password'],
                        ],
                    ],
                    'enable_update_status_module' => false,
                    'enable_update_status_emails' => false,
                ],
            ],
        ];

        install_drupal($class_loader, $settings);

        $settingsFile = $root . '/sites/default/settings.php';
        if (file_exists($settingsFile)) {
            @chmod($settingsFile, 0666);
            $content = file_get_contents($settingsFile);
            if (strpos($content, 'trusted_host_patterns') === false) {
                $content .= "\\n\\$settings['trusted_host_patterns'] = ['^localhost$', '^127\\\\.0\\\\.0\\\\.1$'];\\n";
                file_put_contents($settingsFile, $content);
            }
        }
        `
      );

      log?.('Configuring Drupal admin UX (Claro, toolbar, frontpage, permissions)...');
      await runPhpCode(
        php,
        `
        ${drupalBootstrapSnippet(phpSingleQuote(documentRoot))}
        \\Drupal::service('theme_installer')->install(['claro']);
        \\Drupal::configFactory()->getEditable('system.theme')->set('admin', 'claro')->save();
        \\Drupal::service('module_installer')->install(['toolbar', 'views']);
        \\Drupal::configFactory()->getEditable('node.settings')->set('use_admin_theme', true)->save();
        \\Drupal::configFactory()->getEditable('system.site')->set('page.front', '/node')->save();
        $anonRole = \\Drupal\\user\\Entity\\Role::load('anonymous');
        if ($anonRole && !$anonRole->hasPermission('access content')) {
            $anonRole->grantPermission('access content');
            $anonRole->save();
        }
        drupal_flush_all_caches();
        `
      );
    }

    return {
      username: 'admin',
      password: site ? '(unchanged)' : password,
    };
  },

  getFileNotFoundAction(relativePath) {
    if (relativePath.endsWith('.php')) {
      return { type: '404' };
    }

    return { type: 'internal-redirect', uri: '/index.php' };
  },

  detectAutoMount(dir) {
    return detectDrupalAutoMount(dir);
  },

  async autoLogin({ dispatch, url, username, password }) {
    const host = new URL(url).host;
    const formGet = await dispatch({
      url: '/user/login',
      method: 'GET',
      headers: { host },
    });
    const html = Buffer.from(formGet.body ?? []).toString('utf8');
    const getCookies = extractSetCookies(formGet.headers);
    const buildIdMatch =
      html.match(/name=["']form_build_id["'][^>]*value=["']([^"']+)["']/i) ??
      html.match(/value=["']([^"']+)["'][^>]*name=["']form_build_id["']/i);

    const params = new URLSearchParams({
      name: username,
      pass: password,
      form_id: 'user_login_form',
      op: 'Log in',
    });
    if (buildIdMatch?.[1]) {
      params.set('form_build_id', buildIdMatch[1]);
    }

    const postRes = await dispatch({
      url: '/user/login',
      method: 'POST',
      headers: {
        host,
        'content-type': 'application/x-www-form-urlencoded',
        ...(getCookies.length ? { cookie: toCookieHeader(getCookies) } : {}),
      },
      body: Buffer.from(params.toString(), 'utf8'),
    });

    const postCookies = extractSetCookies(postRes.headers);
    const location =
      (Array.isArray(postRes.headers?.location) ? postRes.headers.location[0] : postRes.headers?.location) ??
      '/admin/content';

    return {
      status: 302,
      location,
      cookies: [...getCookies, ...postCookies],
    };
  },
};

/**
 * Inspects a host directory for a Drupal module or theme (*.info.yml)
 * and returns mount + postMount activation instructions.
 */
export function detectDrupalAutoMount(dir) {
  const absDir = resolve(dir);

  if (!existsSync(absDir)) {
    return null;
  }

  const infoFiles = readdirSync(absDir).filter((name) => name.endsWith('.info.yml'));

  for (const infoFile of infoFiles) {
    const machineName = infoFile.slice(0, -'.info.yml'.length);

    if (!/^[a-z][a-z0-9_]*$/i.test(machineName)) {
      continue;
    }

    const yaml = readFileSync(join(absDir, infoFile), 'utf8').slice(0, 8192);
    const typeMatch = yaml.match(/^\s*type\s*:\s*['"]?(module|theme)['"]?\s*$/m);

    if (!typeMatch) {
      continue;
    }

    const extType = typeMatch[1];

    if (extType === 'module') {
      return {
        kind: 'drupal-module',
        slug: machineName,
        mounts: [{ hostPath: absDir, vfsPath: `${DOCUMENT_ROOT}/modules/custom/${machineName}` }],
        async postMount({ php, documentRoot, log }) {
          log?.(`Enabling Drupal module "${machineName}"...`);
          await runPhpCode(
            php,
            `
            ${drupalBootstrapSnippet(phpSingleQuote(documentRoot))}
            \\Drupal::service('module_installer')->install([${phpSingleQuote(machineName)}]);
            `
          );
        },
      };
    }

    if (extType === 'theme') {
      return {
        kind: 'drupal-theme',
        slug: machineName,
        mounts: [{ hostPath: absDir, vfsPath: `${DOCUMENT_ROOT}/themes/custom/${machineName}` }],
        async postMount({ php, documentRoot, log }) {
          log?.(`Installing and activating Drupal theme "${machineName}"...`);
          await runPhpCode(
            php,
            `
            ${drupalBootstrapSnippet(phpSingleQuote(documentRoot))}
            \\Drupal::service('theme_installer')->install([${phpSingleQuote(machineName)}]);
            \\Drupal::configFactory()->getEditable('system.theme')->set('default', ${phpSingleQuote(machineName)})->save();
            `
          );
        },
      };
    }
  }

  // Fallback: custom modules/ or themes/ folder
  if (existsSync(join(absDir, 'modules')) || existsSync(join(absDir, 'themes'))) {
    const slug = basename(absDir);
    return {
      kind: 'drupal-sites-default',
      slug,
      mounts: [{ hostPath: absDir, vfsPath: `${DOCUMENT_ROOT}/sites/default` }],
    };
  }

  return null;
}
