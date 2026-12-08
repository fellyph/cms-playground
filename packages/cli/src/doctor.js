// Preflight diagnostic checks (`cms-playground doctor`) for @cms-playground/cli.

import { accessSync, constants, existsSync } from 'node:fs';
import net from 'node:net';
import { dirname, resolve } from 'node:path';
import { getAdapter, listAdapters } from '@cms-playground/core/adapter';
import { resolveCacheRoot } from '@cms-playground/core/cache';
import { loadPhpWasm } from '@cms-playground/core/runtime';

const MIN_SUPPORTED_NODE_MAJOR = 22;
const RECOMMENDED_NODE_MAJOR = 24;
const RECOMMENDED_NODE_MINOR = 18;

function checkNodeVersion(nodeVersion) {
  const clean = String(nodeVersion ?? '').replace(/^v/, '');
  const [majorStr = '0', minorStr = '0'] = clean.split('.');
  const major = Number.parseInt(majorStr, 10) || 0;
  const minor = Number.parseInt(minorStr, 10) || 0;
  const meetsRecommended =
    major > RECOMMENDED_NODE_MAJOR ||
    (major === RECOMMENDED_NODE_MAJOR && minor >= RECOMMENDED_NODE_MINOR);
  const ok = major >= MIN_SUPPORTED_NODE_MAJOR;

  return {
    name: 'node',
    ok,
    message: meetsRecommended
      ? `Node.js ${clean} satisfies >=${RECOMMENDED_NODE_MAJOR}.${RECOMMENDED_NODE_MINOR}.0`
      : ok
        ? `Node.js ${clean} is supported (recommended >=${RECOMMENDED_NODE_MAJOR}.${RECOMMENDED_NODE_MINOR}.0)`
        : `Node.js ${clean} is below minimum >=${MIN_SUPPORTED_NODE_MAJOR}.0.0 (recommended >=${RECOMMENDED_NODE_MAJOR}.${RECOMMENDED_NODE_MINOR}.0)`,
    details: {
      current: clean,
      minimum: `>=${MIN_SUPPORTED_NODE_MAJOR}.0.0`,
      recommended: `>=${RECOMMENDED_NODE_MAJOR}.${RECOMMENDED_NODE_MINOR}.0`,
    },
  };
}

async function checkPhpWasm(loadPhpWasmImpl) {
  try {
    const mod = await loadPhpWasmImpl();
    const valid = Boolean(mod?.PHP && mod?.PHPRequestHandler && mod?.loadNodeRuntime);
    return {
      name: 'php-wasm',
      ok: valid,
      message: valid
        ? '@php-wasm/node is loadable'
        : '@php-wasm/node loaded without expected runtime exports',
    };
  } catch (error) {
    return {
      name: 'php-wasm',
      ok: false,
      message: `Failed to load @php-wasm/node: ${error?.message ?? error}`,
    };
  }
}

function checkCacheDir(resolveCacheRootImpl) {
  const root = resolve(resolveCacheRootImpl());
  const exists = existsSync(root);

  try {
    if (exists) {
      accessSync(root, constants.W_OK);
      return {
        name: 'cache',
        ok: true,
        message: `Cache directory is writable (${root})`,
        details: { path: root, exists: true, writable: true },
      };
    }

    let probeDir = dirname(root);
    while (!existsSync(probeDir)) {
      const parent = dirname(probeDir);
      if (parent === probeDir) {
        break;
      }
      probeDir = parent;
    }

    accessSync(probeDir, constants.W_OK);
    return {
      name: 'cache',
      ok: true,
      message: `Cache root will be created at ${root}`,
      details: { path: root, exists: false, writable: true },
    };
  } catch (error) {
    return {
      name: 'cache',
      ok: false,
      message: `Cache directory is not writable (${root}): ${error?.message ?? error}`,
      details: { path: root, exists, writable: false },
    };
  }
}

export function probeTcpPort(port, host = '127.0.0.1') {
  return new Promise((resolveProbe) => {
    const server = net.createServer();
    server.unref();
    server.once('error', (error) => {
      resolveProbe({ ok: false, code: error?.code ?? 'ERR_LISTEN', message: error?.message ?? String(error) });
    });
    server.once('listening', () => {
      const address = server.address();
      server.close(() => resolveProbe({ ok: true, port: address?.port ?? port }));
    });
    server.listen(port, host);
  });
}

async function checkPortAvailability(port, host, probePortImpl) {
  if (port === 0) {
    return {
      name: 'port',
      ok: true,
      message: `Ephemeral port requested (--port=0 on ${host})`,
      details: { host, port: 0, available: true },
    };
  }

  const res = await probePortImpl(port, host);
  if (res.ok) {
    return {
      name: 'port',
      ok: true,
      message: `Port ${port} on ${host} is available`,
      details: { host, port, available: true },
    };
  }

  return {
    name: 'port',
    ok: false,
    message:
      res.code === 'EADDRINUSE'
        ? `Port ${port} on ${host} is already in use (pass --port=0 or choose another port)`
        : `Cannot bind ${host}:${port}: ${res.message}`,
    details: { host, port, available: false, code: res.code },
  };
}

async function checkAutoMount(cwd, { cms, getAdapterImpl, listAdaptersImpl }) {
  const absDir = resolve(cwd);
  const candidates = cms ? [getAdapterImpl(cms)].filter(Boolean) : listAdaptersImpl();

  for (const adapter of candidates) {
    if (typeof adapter.detectAutoMount !== 'function') {
      continue;
    }
    try {
      const detected = await adapter.detectAutoMount(absDir);
      if (detected) {
        return {
          name: 'auto-mount',
          ok: true,
          message: `Detected ${adapter.label} (${detected.kind}) in ${absDir}`,
          details: {
            detected: true,
            cms: adapter.name,
            kind: detected.kind,
            mounts: detected.mounts ?? [],
          },
        };
      }
    } catch {
      // Continue checking remaining adapters.
    }
  }

  return {
    name: 'auto-mount',
    ok: true,
    message: `No CMS extension/plugin/theme detected in ${absDir}`,
    details: { detected: false, cms: cms ?? null },
  };
}

/**
 * Runs ordered preflight checks for Node.js, PHP-WASM, cache writability, port availability, and auto-mount.
 */
export async function runDoctorChecks({
  cwd = process.cwd(),
  port = 8790,
  host = '127.0.0.1',
  cms = null,
  nodeVersion = process.versions.node,
  loadPhpWasmImpl = loadPhpWasm,
  resolveCacheRootImpl = resolveCacheRoot,
  listAdaptersImpl = listAdapters,
  getAdapterImpl = getAdapter,
  probePortImpl = probeTcpPort,
} = {}) {
  const checks = [
    checkNodeVersion(nodeVersion),
    await checkPhpWasm(loadPhpWasmImpl),
    checkCacheDir(resolveCacheRootImpl),
    await checkPortAvailability(port, host, probePortImpl),
    await checkAutoMount(cwd, { cms, getAdapterImpl, listAdaptersImpl }),
  ];

  return {
    ok: checks.every((c) => c.ok),
    checks,
  };
}

/**
 * Formats doctor check results for human-readable terminal output.
 */
export function formatDoctorText(report) {
  const lines = ['CMS Playground Doctor', ''];
  for (const check of report.checks) {
    const status = check.ok ? 'ok  ' : 'fail';
    lines.push(`  ${status} ${check.name.padEnd(12)} ${check.message}`);
  }
  lines.push('');
  lines.push(report.ok ? 'All preflight checks passed.' : 'One or more preflight checks failed.');
  return lines.join('\n');
}
