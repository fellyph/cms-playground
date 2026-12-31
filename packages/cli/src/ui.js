import { formatRemoteLocation, parseRemoteMountSpec } from '@cms-playground/core/remote';

const ANSI_PATTERN = /\x1b\[[0-9;]*[a-zA-Z]/g;
const HTTP_LOG_PATTERN = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)\s+(\d{3})\s+(.+)$/;
const SPINNER_FRAMES = Object.freeze(['|', '/', '-', '\\']);

const BRAND_ALIASES = Object.freeze({
  joomla: 'joomla',
  wp: 'wp',
  wordpress: 'wp',
  drupal: 'drupal',
  typo3: 'typo3',
  kirby: 'kirby',
  laravel: 'laravel',
});

export function stripAnsi(text) {
  return String(text).replace(ANSI_PATTERN, '');
}

export function resolveColorSupport({
  env = process.env,
  isTTY = Boolean(process.stdout?.isTTY),
  noColor = false,
  agentMode = false,
} = {}) {
  if (noColor || agentMode) {
    return false;
  }

  if (env?.TERM === 'dumb') {
    return false;
  }

  if (env && 'NO_COLOR' in env && env.NO_COLOR !== '') {
    return false;
  }

  if (env?.FORCE_COLOR && env.FORCE_COLOR !== '0') {
    return true;
  }

  return Boolean(isTTY);
}

export function createPalette(enabled = false) {
  const isEnabled = Boolean(enabled);
  const style = (open, close) => (text) => (isEnabled ? `\x1b[${open}m${text}\x1b[${close}m` : String(text));

  return Object.freeze({
    enabled: isEnabled,
    bold: style('1', '22'),
    dim: style('2', '22'),
    underline: style('4', '24'),
    cyan: style('36', '39'),
    green: style('32', '39'),
    yellow: style('33', '39'),
    red: style('31', '39'),
    fg256: (code, text) => style(`38;5;${code}`, '39')(text),
  });
}

function colorizeJoomlaLogo(lines, palette) {
  if (!palette.enabled) {
    return lines;
  }

  return lines.map((line, index) => {
    const left = line.slice(0, 9);
    const center = line.slice(9, 10);
    const right = line.slice(10);
    const leftCode = index < 3 ? 196 : 70;
    const rightCode = index < 3 ? 214 : 33;
    const styledCenter = center === 'X' ? palette.bold(palette.fg256(255, center)) : center;
    return `${palette.fg256(leftCode, left)}${styledCenter}${palette.fg256(rightCode, right)}`;
  });
}

/**
 * Frozen registry of built-in CMS brands, each with a 6-line, 19-column pure ASCII logo.
 */
export const CMS_BRANDS = Object.freeze({
  joomla: Object.freeze({
    id: 'joomla',
    label: 'Joomla',
    tagline: 'Flexible open-source CMS',
    colorCode: 33,
    accentCode: 214,
    logo: Object.freeze([
      '    .--.   .--.    ',
      '   ( () \\ / () )   ',
      "    '--- X ---'    ",
      '    .--- X ---.    ',
      '   ( () / \\ () )   ',
      "    '--'   '--'    ",
    ]),
    colorizeLogo: colorizeJoomlaLogo,
    hints: Object.freeze([]),
  }),
  wp: Object.freeze({
    id: 'wp',
    label: 'WordPress',
    tagline: 'The classic web publishing platform',
    colorCode: 31,
    accentCode: 38,
    logo: Object.freeze([
      '    .---------.    ',
      "  .' \\ \\   / / '.  ",
      ' |  \\ \\ \\ / / /  | ',
      ' |   \\ V   V /   | ',
      "  '.  \\_/ \\_/  .'  ",
      "    '---------'    ",
    ]),
    hints: Object.freeze([]),
  }),
  drupal: Object.freeze({
    id: 'drupal',
    label: 'Drupal',
    tagline: 'Structured content & enterprise CMS',
    colorCode: 39,
    accentCode: 32,
    logo: Object.freeze([
      '         ^         ',
      '        / \\        ',
      '       /   \\       ',
      '      / o o \\      ',
      '     |  \\_/  |     ',
      "      '-----'      ",
    ]),
    hints: Object.freeze([]),
  }),
  typo3: Object.freeze({
    id: 'typo3',
    label: 'TYPO3',
    tagline: 'Enterprise PHP content management',
    colorCode: 208,
    accentCode: 214,
    logo: Object.freeze([
      '    .---.   .--.   ',
      '   /  |  \\ /    \\  ',
      "  |   |   '   T3 | ",
      '  |   \\         /  ',
      "   \\   '-.    .'   ",
      "    '-----'--'     ",
    ]),
    hints: Object.freeze([
      'Fresh TYPO3 installs return 404 on "/" until you create a root page in /typo3 (or run a createStarterSite blueprint).',
    ]),
  }),
  kirby: Object.freeze({
    id: 'kirby',
    label: 'Kirby',
    tagline: 'Flat-file CMS with a fast panel',
    colorCode: 255,
    accentCode: 220,
    logo: Object.freeze([
      '     .-------.     ',
      '    /   | _/  \\    ',
      '   /    |/     \\   ',
      '   \\    |\\     /   ',
      '    \\   | \\_  /    ',
      "     '-------'     ",
    ]),
    hints: Object.freeze([
      'Flat-file CMS: edit content/ directly or sign in at /panel.',
    ]),
  }),
  laravel: Object.freeze({
    id: 'laravel',
    label: 'Laravel',
    tagline: 'PHP framework with Artisan and SQLite',
    colorCode: 196,
    accentCode: 203,
    logo: Object.freeze([
      '      ____         ',
      '     /   /         ',
      '    /   /      __  ',
      '   /   /      / /  ',
      '  /   /______/ /   ',
      ' /____________/    ',
    ]),
    hints: Object.freeze([
      'Define web routes in routes/web.php and place public assets in public/.',
    ]),
  }),
});

function deriveInitials(labelOrName) {
  const cleaned = String(labelOrName ?? '')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim();

  if (!cleaned) {
    return 'CM';
  }

  const parts = cleaned.split(/\s+/);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }

  const word = parts[0].toUpperCase();
  return word.length >= 2 ? word.slice(0, 2) : `${word}S`;
}

function buildFallbackLogo(initials) {
  const badge = String(initials).slice(0, 2).padEnd(2, 'X').toUpperCase();
  return Object.freeze([
    '   .----------.    ',
    '  /            \\   ',
    ` |    [ ${badge} ]    |  `,
    ' |  PLAYGROUND  |  ',
    '  \\            /   ',
    "   '----------'    ",
  ]);
}

/**
 * Resolves CMS brand metadata (logo, colors, tagline, hints) for an adapter object or name.
 */
export function getCmsBrand(adapterOrName) {
  const isObj = adapterOrName && typeof adapterOrName === 'object';
  const rawName = isObj ? adapterOrName.name : adapterOrName;
  const normalized = String(rawName ?? '').trim().toLowerCase();
  const canonical = BRAND_ALIASES[normalized] ?? normalized;
  const builtin = CMS_BRANDS[canonical] ?? null;

  let base;
  if (builtin) {
    base = builtin;
  } else {
    const label = (isObj && adapterOrName.label) || (canonical ? canonical.toUpperCase() : 'CMS');
    const initials = deriveInitials(label || canonical);
    base = Object.freeze({
      id: canonical || 'cms',
      label,
      tagline: 'Custom CMS Playground adapter',
      colorCode: 36,
      accentCode: 39,
      logo: buildFallbackLogo(initials),
      hints: Object.freeze([]),
    });
  }

  if (isObj && adapterOrName.branding && typeof adapterOrName.branding === 'object') {
    return Object.freeze({
      ...base,
      ...adapterOrName.branding,
      logo: Array.isArray(adapterOrName.branding.logo)
        ? Object.freeze([...adapterOrName.branding.logo])
        : base.logo,
      hints: Array.isArray(adapterOrName.branding.hints)
        ? Object.freeze([...adapterOrName.branding.hints])
        : base.hints,
    });
  }

  return base;
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) {
    return '0 ms';
  }

  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }

  return `${(Math.round(ms / 100) / 10).toFixed(1)} s`;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${Math.max(0, Math.round(bytes || 0))} B`;
  }

  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let idx = 0;

  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }

  return `${value.toFixed(1)} ${units[idx]}`;
}

function styleLogoLines(brand, palette) {
  if (typeof brand.colorizeLogo === 'function') {
    return brand.colorizeLogo(brand.logo, palette);
  }

  if (!palette.enabled) {
    return brand.logo;
  }

  return brand.logo.map((line) => palette.fg256(brand.colorCode, line));
}

function combineLogoAndMeta(logoLines, metaLines, gap = '   ') {
  const totalRows = Math.max(logoLines.length, metaLines.length);
  const blankLogo = ' '.repeat(stripAnsi(logoLines[0] ?? '').length);
  const out = [];

  for (let i = 0; i < totalRows; i++) {
    const left = logoLines[i] ?? blankLogo;
    const right = metaLines[i] ?? '';
    out.push(right ? `${left}${gap}${right}` : left);
  }

  return out;
}

/**
 * Renders the 6-line ASCII logo for a CMS adapter or name.
 */
export function renderCmsLogo(adapterOrName, { color = false } = {}) {
  const brand = getCmsBrand(adapterOrName);
  const palette = createPalette(color);
  return styleLogoLines(brand, palette).join('\n');
}

export function renderCmsHeader({
  adapter,
  action,
  version = null,
  phpVersion = null,
  color = false,
}) {
  const brand = getCmsBrand(adapter);
  const palette = createPalette(color);
  const logoLines = styleLogoLines(brand, palette);
  const label = adapter?.label ?? brand.label;

  const details = [];
  if (version) {
    details.push(`Version: ${version}`);
  }
  if (phpVersion) {
    details.push(`PHP: ${phpVersion}`);
  }

  const titleLine = action
    ? `${palette.bold(palette.fg256(brand.colorCode, label))} ${palette.dim('-')} ${palette.bold(action)}`
    : palette.bold(palette.fg256(brand.colorCode, label));

  const metaLines = [
    '',
    titleLine,
    palette.dim(brand.tagline),
    '',
    details.length > 0 ? palette.dim(details.join('  |  ')) : '',
    '',
  ];

  return combineLogoAndMeta(logoLines, metaLines).join('\n');
}

/**
 * Renders the ready banner for `cms-playground start`.
 * Preserves exact Site:, Admin:, Login:, and "Press Ctrl+C to stop." line shapes for parsers and clickable URLs.
 */
export function renderStartBanner({
  adapter,
  instance,
  durationMs = null,
  siteDir = null,
  loginRequested = false,
  remoteMount = null,
  syncUrl = null,
  color = false,
}) {
  const brand = getCmsBrand(adapter);
  const palette = createPalette(color);
  const logoLines = styleLogoLines(brand, palette);
  const label = adapter?.label ?? brand.label;
  const versionText = instance.version ? ` ${instance.version}` : '';
  const readyText = Number.isFinite(durationMs)
    ? `Ready in ${formatDuration(durationMs)}`
    : 'Server ready';

  const metaLines = [
    `${palette.bold(palette.fg256(brand.colorCode, `${label}${versionText}`))} ${palette.dim(`(PHP ${instance.phpVersion})`)}`,
    palette.dim(brand.tagline),
    '',
    palette.green(readyText),
    '',
    '',
  ];

  const lines = [
    ...combineLogoAndMeta(logoLines, metaLines),
    '',
    `  ${palette.dim('Site:')}    ${palette.underline(palette.cyan(`${instance.url}/`))}`,
  ];

  if (instance.adminUrl) {
    lines.push(`  ${palette.dim('Admin:')}   ${palette.underline(palette.cyan(instance.adminUrl))}`);
  }
  if (instance.username != null && instance.password != null) {
    lines.push(`  ${palette.dim('Login:')}   ${palette.bold(instance.username)} ${palette.dim('/')} ${palette.bold(instance.password)}`);
  }

  if (siteDir) {
    lines.push(`  ${palette.dim('SiteDir:')} ${siteDir}`);
  }

  if (Array.isArray(instance.mounts) && instance.mounts.length > 0) {
    instance.mounts.forEach((mount, idx) => {
      const prefix = idx === 0 ? `  ${palette.dim('Mounts:')}  ` : '           ';
      lines.push(`${prefix}${mount.hostPath} ${palette.dim('->')} ${mount.vfsPath}`);
    });
  }

  if (instance.publishUrl) {
    lines.push(
      `  ${palette.dim('Publish:')} ${palette.bold('POST')} ${palette.cyan(instance.publishUrl)} ${palette.dim('->')} ${instance.publishOutputDir}`
    );
  }

  const effectiveRemoteMount = remoteMount ?? instance.remoteMount ?? null;
  if (effectiveRemoteMount) {
    const remoteLabel = typeof effectiveRemoteMount === 'string'
      ? formatRemoteLocation(parseRemoteMountSpec(effectiveRemoteMount))
      : effectiveRemoteMount.location.formatted;
    lines.push(`  ${palette.dim('Remote:')}  ${remoteLabel}`);
  }

  const effectiveSyncUrl = syncUrl ?? instance.syncUrl ?? null;
  if (effectiveSyncUrl) {
    lines.push(
      `  ${palette.dim('Sync URL:')} ${palette.underline(palette.cyan(effectiveSyncUrl))}`
    );
  }

  if (instance.loginUrl) {
    lines.push(
      `  ${palette.dim('Auto-login:')} ${palette.underline(palette.cyan(instance.loginUrl))}`
    );
  } else if (loginRequested) {
    lines.push('  Auto-login unavailable. Sign in at the Admin URL with your existing password.');
  }

  if (brand.hints.length > 0) {
    lines.push('');
    for (const hint of brand.hints) {
      lines.push(`  ${palette.yellow('Tip:')} ${palette.dim(hint)}`);
    }
  }

  lines.push('');
  lines.push(palette.dim('Press Ctrl+C to stop.'));

  return lines.join('\n');
}

export function renderList(adapters, { color = false, compact = false } = {}) {
  const palette = createPalette(color);
  const sections = [palette.bold('Available CMS Playgrounds')];

  if (compact) {
    const row = (flag, label, version, php, style = (text) => text) =>
      `  ${style(flag.padEnd(10))} ${label.padEnd(11)} ${version.padEnd(10)} ${php}`;
    sections.push('', palette.dim(row('Flag', 'CMS', 'Version', 'PHP')));
    for (const adapter of adapters) {
      const flag = `--${adapter.name}`;
      const version = String(adapter.defaultVersion ?? 'latest');
      sections.push(row(flag, adapter.label, version, adapter.defaultPhp ?? '-', palette.cyan));
    }
    sections.push('', '  cms-playground start --wp', '  cms-playground list --all  # Show details');
    return sections.join('\n');
  }

  for (const adapter of adapters) {
    const brand = getCmsBrand(adapter);
    const logoLines = styleLogoLines(brand, palette);
    const extraAliases = (adapter.aliases ?? []).filter(
      (alias) => alias.toLowerCase() !== String(adapter.name).toLowerCase()
    );
    const aliasText = extraAliases.length > 0
      ? ` ${palette.dim(`(alias: ${extraAliases.map((a) => `--${a}`).join(', ')})`)}`
      : '';
    const supportedPhp = Array.isArray(adapter.supportedPhp) ? adapter.supportedPhp.join(', ') : '';
    const defaultPhp = adapter.defaultPhp ?? '';

    const metaLines = [
      `${palette.bold(palette.fg256(brand.colorCode, `--${adapter.name}`))}  ${palette.bold(adapter.label)}${aliasText}`,
      palette.dim(brand.tagline),
      '',
      `${palette.dim('PHP:')}   ${supportedPhp}${defaultPhp ? ` ${palette.dim(`(default ${defaultPhp})`)}` : ''}`,
      adapter.adminPath === null ? '' : `${palette.dim('Admin:')} ${adapter.adminPath ?? '/'}`,
      adapter.cliEntrypoint
        ? `${palette.dim('CLI:')}   ${adapter.cliEntrypoint}`
        : palette.dim(`Start: cms-playground start --${adapter.name}`),
    ];

    sections.push('');
    sections.push(combineLogoAndMeta(logoLines, metaLines).join('\n'));
  }

  return sections.join('\n');
}

export function renderCacheList(summary, { cms = null, color = false } = {}) {
  const palette = createPalette(color);
  const lines = [`${palette.dim('Cache root:')} ${summary.root}`];

  if (!summary.buckets || summary.buckets.length === 0) {
    lines.push(palette.dim(cms ? `No cached files for --${cms}.` : 'Cache is empty.'));
    return lines.join('\n');
  }

  lines.push('');
  const maxNameWidth = Math.max(14, ...summary.buckets.map((b) => b.name.length));
  for (const bucket of summary.buckets) {
    const brand = CMS_BRANDS[bucket.name];
    const nameLabel = bucket.name.padEnd(maxNameWidth);
    const styledName = brand ? palette.fg256(brand.colorCode, nameLabel) : nameLabel;
    const filesLabel = `${String(bucket.files).padStart(5)} file(s)`;
    const sizeLabel = formatBytes(bucket.bytes);
    lines.push(`  ${styledName} ${palette.dim(filesLabel)}  ${palette.bold(sizeLabel)}`);
  }

  lines.push('');
  lines.push(
    `${palette.bold('Total:')} ${summary.totalFiles} file(s), ${palette.bold(formatBytes(summary.totalBytes))}`
  );

  return lines.join('\n');
}

export function renderCacheClear(result, { cms = null, color = false } = {}) {
  const palette = createPalette(color);

  if (!result.cleared) {
    return palette.dim(cms ? `No cached files for --${cms}.` : 'Cache is already empty.');
  }

  const scope = cms ? `--${cms} cache` : 'cache';
  const msg = `Cleared ${scope} (${result.removedFiles} file(s), ${formatBytes(result.freedBytes)} freed).`;
  return palette.green(msg);
}

export function renderRequestLog(message, paletteOrEnabled = false) {
  const palette = typeof paletteOrEnabled === 'object' && paletteOrEnabled !== null
    ? paletteOrEnabled
    : createPalette(Boolean(paletteOrEnabled));
  const text = String(message);
  const match = text.match(HTTP_LOG_PATTERN);

  if (!match) {
    return palette.enabled ? palette.dim(text) : text;
  }

  const [, method, path, statusStr, rest] = match;
  const status = Number(statusStr);
  let styledStatus = statusStr;

  if (status >= 500) {
    styledStatus = palette.red(statusStr);
  } else if (status >= 400) {
    styledStatus = palette.yellow(statusStr);
  } else if (status >= 300) {
    styledStatus = palette.cyan(statusStr);
  } else {
    styledStatus = palette.green(statusStr);
  }

  return `${palette.bold(method)} ${path} ${styledStatus} ${palette.dim(rest)}`;
}

export function createProgressReporter({
  stream = process.stdout,
  color = false,
  isTTY = Boolean(stream?.isTTY),
  quiet = false,
  verbosity = 'normal',
} = {}) {
  if (quiet) {
    const noop = () => {};
    return {
      log: noop,
      succeed: noop,
      fail: noop,
      stop: noop,
      startRequestLogging: noop,
    };
  }

  const palette = createPalette(color);
  const useSpinner = Boolean(isTTY) && verbosity !== 'debug';
  let requestMode = false;

  if (!useSpinner) {
    return {
      log(message) {
        const line = requestMode ? renderRequestLog(message, palette) : String(message);
        stream.write(`${line}\n`);
      },
      succeed(message) {
        if (message) {
          stream.write(`${String(message)}\n`);
        }
      },
      fail(message) {
        if (message) {
          stream.write(`${String(message)}\n`);
        }
      },
      stop() {},
      startRequestLogging() {
        requestMode = true;
      },
    };
  }

  let activeMessage = null;
  let startedAt = 0;
  let frameIdx = 0;
  let timer = null;

  const stopTimer = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const renderFrame = () => {
    if (activeMessage === null) {
      return;
    }
    const frame = SPINNER_FRAMES[frameIdx % SPINNER_FRAMES.length];
    frameIdx += 1;
    // Reserve four columns for the spinner and one to avoid wrapping before the next erase.
    const width = (stream.columns || 80) - 5;
    if (width < 3) return;
    const visible = activeMessage.length > width
      ? `${activeMessage.slice(0, width - 3)}...`
      : activeMessage;
    stream.write(`\r\x1b[2K  ${palette.cyan(frame)} ${visible}`);
  };

  const finishActive = (ok) => {
    stopTimer();
    if (activeMessage === null) {
      return;
    }
    const elapsed = formatDuration(performance.now() - startedAt);
    const marker = ok
      ? (palette.enabled ? palette.green('✓') : 'ok')
      : (palette.enabled ? palette.red('✗') : 'fail');
    stream.write(`\r\x1b[2K  ${marker} ${activeMessage} ${palette.dim(`(${elapsed})`)}\n`);
    activeMessage = null;
  };

  return {
    log(message) {
      const text = String(message);
      if (requestMode) {
        stream.write(`${renderRequestLog(text, palette)}\n`);
        return;
      }

      finishActive(true);
      // Paths with wide characters or control sequences have unpredictable display widths.
      if (!/^[ -~]+$/.test(text)) {
        stream.write(`  ${text}\n`);
        return;
      }
      activeMessage = text;
      startedAt = performance.now();
      frameIdx = 0;
      renderFrame();
      timer = setInterval(renderFrame, 80);
      timer.unref?.();
    },
    succeed(message) {
      finishActive(true);
      if (message) {
        const marker = palette.enabled ? palette.green('✓') : 'ok';
        stream.write(`  ${marker} ${String(message)}\n`);
      }
    },
    fail(message) {
      finishActive(false);
      if (message) {
        const marker = palette.enabled ? palette.red('✗') : 'fail';
        stream.write(`  ${marker} ${String(message)}\n`);
      }
    },
    stop() {
      finishActive(true);
    },
    startRequestLogging() {
      finishActive(true);
      requestMode = true;
    },
  };
}

/**
 * Formats a classified PlaygroundError for human-readable stderr output.
 */
export function formatError(classified, { color = false } = {}) {
  const palette = createPalette(color);
  const message = classified?.message ?? String(classified);
  const lines = [`${palette.red(palette.bold('Error:'))} ${message}`];

  if (classified?.pointer) {
    lines.push(`  ${palette.dim('Location:')} ${palette.yellow(classified.pointer)}`);
  }

  if (classified?.code && classified.code !== 'unknown_error') {
    lines.push(`  ${palette.dim('Code:')} ${palette.dim(classified.code)}`);
  }

  if (Array.isArray(classified?.suggestions) && classified.suggestions.length > 0) {
    if (classified.suggestions.length === 1) {
      lines.push(`  ${palette.yellow('Hint:')} ${classified.suggestions[0]}`);
    } else {
      lines.push(`  ${palette.yellow('Hint:')}`);
      for (const suggestion of classified.suggestions) {
        lines.push(`    - ${suggestion}`);
      }
    }
  }

  if (classified?.recovery) {
    lines.push(`  ${palette.cyan('Try:')} ${palette.bold(palette.cyan(classified.recovery))}`);
  }

  return lines.join('\n');
}

export function createUi({
  env = process.env,
  stream = process.stdout,
  noColor = false,
  agentMode = false,
  quiet = false,
  verbosity = 'normal',
} = {}) {
  const isTTY = Boolean(stream?.isTTY);
  const color = resolveColorSupport({ env, isTTY, noColor, agentMode });
  const palette = createPalette(color);

  return {
    color,
    isTTY,
    palette,
    quiet: Boolean(quiet),
    verbosity,
    formatDuration,
    formatBytes,
    renderStartBanner: (opts) => renderStartBanner({ ...opts, color }),
    renderCmsHeader: (opts) => renderCmsHeader({ ...opts, color }),
    renderList: (adapters, opts = {}) => renderList(adapters, { ...opts, color }),
    renderCacheList: (summary, opts = {}) => renderCacheList(summary, { ...opts, color }),
    renderCacheClear: (result, opts = {}) => renderCacheClear(result, { ...opts, color }),
    formatError: (classified) => formatError(classified, { color }),
    createProgressReporter: (overrides = {}) =>
      createProgressReporter({
        stream,
        color,
        isTTY: isTTY && env?.TERM !== 'dumb',
        quiet,
        verbosity,
        ...overrides,
      }),
  };
}
