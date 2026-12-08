#!/usr/bin/env node
// Head-to-head performance & agent-workflow benchmark:
// @cms-playground/cli (--wp) vs @wp-playground/cli (workers=1 and default workers).
//
// Usage:
//   node scripts/benchmark-wp-playground.mjs [options]
//
// Options:
//   --php=<version>        PHP version for both CLIs (default: 8.4)
//   --wp=<version>         WordPress version for both CLIs (default: latest)
//   --wp-cli=<path>        Path to @wp-playground/cli wp-playground.js (auto-detected if omitted)
//   --warm-runs=<n>        Warm boot & blueprint iterations (default: 3)
//   --http-runs=<n>        Sequential HTTP requests per route (default: 20)
//   --skip-cold            Skip cold-boot (empty cache) benchmark
//   --output=<path>        JSON output path (default: docs/benchmarks/results-latest.json)

import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { cpus, homedir, platform, release, tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const CMS_CLI_BIN = join(REPO_ROOT, 'packages/cli/bin/cms-playground.mjs');

function parseArgs(argv) {
  const opts = {
    php: '8.4',
    wp: 'latest',
    wpCli: null,
    warmRuns: 3,
    httpRuns: 20,
    skipCold: false,
    output: join(REPO_ROOT, 'docs/benchmarks/results-latest.json'),
  };

  for (const arg of argv) {
    if (arg.startsWith('--php=')) opts.php = arg.slice(6);
    else if (arg.startsWith('--wp=')) opts.wp = arg.slice(5);
    else if (arg.startsWith('--wp-cli=')) opts.wpCli = resolve(arg.slice(9));
    else if (arg.startsWith('--warm-runs=')) opts.warmRuns = Math.max(1, Number(arg.slice(12)));
    else if (arg.startsWith('--http-runs=')) opts.httpRuns = Math.max(1, Number(arg.slice(12)));
    else if (arg === '--skip-cold') opts.skipCold = true;
    else if (arg.startsWith('--output=')) opts.output = resolve(arg.slice(9));
  }

  return opts;
}

function findWpPlaygroundCli(explicitPath) {
  if (explicitPath) {
    if (!existsSync(explicitPath)) {
      throw new Error(`--wp-cli path not found: ${explicitPath}`);
    }
    return explicitPath;
  }

  const npxRoot = join(homedir(), '.npm', '_npx');
  if (!existsSync(npxRoot)) {
    throw new Error('Could not find ~/.npm/_npx. Run `npx -y @wp-playground/cli@latest --version` first or pass --wp-cli=<path>.');
  }

  const candidates = [];
  for (const entry of readdirSync(npxRoot)) {
    const candidate = join(npxRoot, entry, 'node_modules', '@wp-playground', 'cli', 'wp-playground.js');
    if (existsSync(candidate)) {
      const pkgPath = join(dirname(candidate), 'package.json');
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      const mtimeMs = statSync(candidate).mtimeMs;
      candidates.push({ path: candidate, version: pkg.version, mtimeMs });
    }
  }

  if (candidates.length === 0) {
    throw new Error('No @wp-playground/cli installation found in ~/.npm/_npx. Run `npx -y @wp-playground/cli@latest --version` first.');
  }

  // Prefer highest semver, tie-break by newest mtime.
  candidates.sort((a, b) => {
    const av = a.version.split('.').map(Number);
    const bv = b.version.split('.').map(Number);
    for (let i = 0; i < 3; i++) {
      if ((bv[i] || 0) !== (av[i] || 0)) return (bv[i] || 0) - (av[i] || 0);
    }
    return b.mtimeMs - a.mtimeMs;
  });

  return candidates[0].path;
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolvePort(port));
    });
  });
}

function stats(values) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const pct = (p) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Number(sorted[idx].toFixed(1));
  };
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(1)),
    p50: pct(50),
    p95: pct(95),
    p99: pct(99),
    max: Number(sorted[sorted.length - 1].toFixed(1)),
    mean: Number((sum / sorted.length).toFixed(1)),
  };
}

function estTokens(bytes) {
  return Math.ceil(bytes / 4);
}

function sampleProcessTreeRssKb(rootPid) {
  try {
    // Sum RSS of rootPid and any direct child processes on macOS/Linux.
    const out = execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const rows = out
      .trim()
      .split('\n')
      .map((line) => line.trim().split(/\s+/).map(Number))
      .filter((r) => r.length === 3 && !Number.isNaN(r[0]));

    const pids = new Set([rootPid]);
    let added = true;
    while (added) {
      added = false;
      for (const [pid, ppid] of rows) {
        if (pids.has(ppid) && !pids.has(pid)) {
          pids.add(pid);
          added = true;
        }
      }
    }

    let totalKb = 0;
    for (const [pid, , rss] of rows) {
      if (pids.has(pid)) totalKb += rss;
    }
    return totalKb;
  } catch {
    return 0;
  }
}

async function stopProcess(child, timeoutMs = 10_000) {
  if (!child || child.exitCode !== null || child.killed) {
    return { exitCode: child?.exitCode ?? 0, stopMs: 0 };
  }

  const t0 = performance.now();
  return new Promise((resolveStop) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);

    child.once('exit', (code) => {
      clearTimeout(timer);
      resolveStop({ exitCode: code, stopMs: Number((performance.now() - t0).toFixed(1)) });
    });

    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolveStop({ exitCode: child.exitCode ?? -1, stopMs: Number((performance.now() - t0).toFixed(1)) });
    }
  });
}

async function spawnAndWaitReady({ command, args, port, env = {}, timeoutMs = 180_000, cwd = REPO_ROOT }) {
  const t0 = performance.now();
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => {
    stdout += d.toString('utf8');
  });
  child.stderr.on('data', (d) => {
    stderr += d.toString('utf8');
  });

  let peakRssKb = 0;
  const rssTimer = setInterval(() => {
    if (child.exitCode === null && child.pid) {
      const rss = sampleProcessTreeRssKb(child.pid);
      if (rss > peakRssKb) peakRssKb = rss;
    }
  }, 150);
  rssTimer.unref();

  const url = `http://127.0.0.1:${port}`;
  let readyMs = null;

  try {
    while (performance.now() - t0 < timeoutMs) {
      if (child.exitCode !== null) {
        throw new Error(
          `Server exited early with code ${child.exitCode}.\nSTDOUT:\n${stdout.slice(-1000)}\nSTDERR:\n${stderr.slice(-1000)}`
        );
      }

      try {
        const res = await fetch(`${url}/`, { signal: AbortSignal.timeout(3000) });
        if (res.status === 200) {
          await res.text();
          readyMs = Number((performance.now() - t0).toFixed(1));
          const rss = sampleProcessTreeRssKb(child.pid);
          if (rss > peakRssKb) peakRssKb = rss;
          break;
        }
      } catch {
        // server not listening yet
      }

      await new Promise((r) => setTimeout(r, 30));
    }

    if (readyMs === null) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${url}/.\nSTDOUT:\n${stdout.slice(-1000)}\nSTDERR:\n${stderr.slice(-1000)}`);
    }

    return {
      child,
      url,
      readyMs,
      getPeakRssMb: () => Number((peakRssKb / 1024).toFixed(1)),
      sampleRssNow: () => {
        if (child.pid && child.exitCode === null) {
          const rss = sampleProcessTreeRssKb(child.pid);
          if (rss > peakRssKb) peakRssKb = rss;
        }
      },
      getLogs: () => ({ stdout, stderr }),
      stop: async () => {
        clearInterval(rssTimer);
        return stopProcess(child);
      },
    };
  } catch (err) {
    clearInterval(rssTimer);
    await stopProcess(child);
    throw err;
  }
}

async function runCommandTimed(command, args, { env = {}, cwd = REPO_ROOT, timeoutMs = 180_000 } = {}) {
  const t0 = performance.now();
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });

    let peakRssKb = 0;
    const rssTimer = setInterval(() => {
      if (child.exitCode === null && child.pid) {
        const rss = sampleProcessTreeRssKb(child.pid);
        if (rss > peakRssKb) peakRssKb = rss;
      }
    }, 150);
    rssTimer.unref();

    const killTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      clearInterval(rssTimer);
      reject(new Error(`Command timed out after ${timeoutMs}ms: ${command} ${args.join(' ')}`));
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(killTimer);
      clearInterval(rssTimer);
      reject(err);
    });

    child.on('exit', (code) => {
      clearTimeout(killTimer);
      clearInterval(rssTimer);
      resolveRun({
        code,
        durationMs: Number((performance.now() - t0).toFixed(1)),
        stdout,
        stderr,
        peakRssMb: Number((peakRssKb / 1024).toFixed(1)),
      });
    });
  });
}

async function benchSequentialRoutes(url, routes, runs) {
  const results = {};
  for (const route of routes) {
    // Warmup
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${url}${route.path}`);
      await r.arrayBuffer();
    }

    const times = [];
    let lastStatus = 0;
    let bodyBytes = 0;
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      const res = await fetch(`${url}${route.path}`);
      const buf = await res.arrayBuffer();
      times.push(performance.now() - t0);
      lastStatus = res.status;
      bodyBytes = buf.byteLength;
    }

    results[route.name] = {
      path: route.path,
      status: lastStatus,
      bodyBytes,
      latencyMs: stats(times),
    };
  }
  return results;
}

async function benchConcurrency(url, path, concurrencyLevels, totalRequests = 32, onSample = null) {
  const results = {};

  for (const c of concurrencyLevels) {
    const times = [];
    let errors = 0;
    let nextIdx = 0;
    const t0 = performance.now();

    const workers = Array.from({ length: c }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= totalRequests) break;
        const rt0 = performance.now();
        try {
          const res = await fetch(`${url}${path}`);
          await res.arrayBuffer();
          if (res.status !== 200) errors++;
          times.push(performance.now() - rt0);
        } catch {
          errors++;
        }
        if (onSample) onSample();
      }
    });

    await Promise.all(workers);
    const totalMs = performance.now() - t0;
    results[`c${c}`] = {
      concurrency: c,
      requests: totalRequests,
      errors,
      totalMs: Number(totalMs.toFixed(1)),
      reqPerSec: Number(((totalRequests - errors) / (totalMs / 1000)).toFixed(2)),
      latencyMs: stats(times),
    };
  }

  return results;
}

function createMcpClient(cmd, args, env = {}) {
  const child = spawn(cmd, args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const rl = createInterface({ input: child.stdout });
  const pending = new Map();
  let nextId = 1;
  let stderr = '';

  child.stderr.on('data', (d) => {
    stderr += d.toString('utf8');
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`));
        else res({ result: msg.result, rawBytes: Buffer.byteLength(trimmed, 'utf8') });
      }
    } catch {
      // ignore non-JSON lines
    }
  });

  function request(method, params = {}) {
    const id = nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    const t0 = performance.now();
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectReq(new Error(`MCP request ${method} timed out. STDERR: ${stderr.slice(-500)}`));
      }, 120_000);

      pending.set(id, {
        resolve: ({ result, rawBytes }) => {
          clearTimeout(timer);
          resolveReq({
            result,
            rawBytes,
            durationMs: Number((performance.now() - t0).toFixed(1)),
          });
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectReq(err);
        },
      });

      child.stdin.write(`${payload}\n`);
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async function close() {
    rl.close();
    return stopProcess(child, 5000);
  }

  return { request, notify, close };
}

function writeBenchPlugin(pluginDir, rev) {
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, 'bench-agent-plugin.php'),
    `<?php
/*
 * Plugin Name: Bench Agent Plugin
 * Version: 1.0.${rev}
 */
add_action('wp_head', function () {
    echo '<meta name="bench-agent-rev" content="${rev}">' . "\\n";
});
`
  );
}

async function runAgentBenchmarks({ wpCliBin, php, wp }) {
  console.log('\n=== Suite 5: Agent-Workflow Benchmarks ===');
  const results = {};

  // A1: CLI / Tool Discovery
  console.log('  [A1] Tool / CLI discovery...');
  const cmsMap = await runCommandTimed('node', [CMS_CLI_BIN, 'map', '--json']);
  const wpHelpTop = await runCommandTimed('node', [wpCliBin, '--help']);
  const wpHelpServer = await runCommandTimed('node', [wpCliBin, 'server', '--help']);

  const cmsMapBytes = Buffer.byteLength(cmsMap.stdout, 'utf8');
  const wpHelpBytes = Buffer.byteLength(wpHelpTop.stdout + wpHelpServer.stdout, 'utf8');

  results.discovery = {
    cmsPlaygroundMapJson: {
      durationMs: cmsMap.durationMs,
      bytes: cmsMapBytes,
      estTokens: estTokens(cmsMapBytes),
      machineParseable: (() => {
        try {
          JSON.parse(cmsMap.stdout);
          return true;
        } catch {
          return false;
        }
      })(),
    },
    wpPlaygroundHelp: {
      durationMs: Number((wpHelpTop.durationMs + wpHelpServer.durationMs).toFixed(1)),
      bytes: wpHelpBytes,
      estTokens: estTokens(wpHelpBytes),
      machineParseable: false,
    },
  };

  // A2: 3-Edit Plugin Verification Loop
  console.log('  [A2] 3-edit WordPress plugin verification loop...');
  const tmpBase = mkdtempSync(join(tmpdir(), 'bench-agent-plugin-'));
  const pluginDir = join(tmpBase, 'bench-agent-plugin');

  try {
    // Pattern 1: cms-playground MCP (stateful server + fetch_page summary)
    console.log('    - Pattern 1: @cms-playground/cli MCP stateful (start_playground + 3x fetch_page summary)...');
    writeBenchPlugin(pluginDir, 1);
    const mcp = createMcpClient('node', [CMS_CLI_BIN, 'mcp']);
    const mcpLoopStart = performance.now();
    let mcpBytes = 0;
    const mcpEditLatencies = [];
    let mcpStartMs = 0;
    let mcpVerifiedCount = 0;

    try {
      const initRes = await mcp.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'bench-agent', version: '1.0.0' },
      });
      mcpBytes += initRes.rawBytes;
      mcp.notify('notifications/initialized', {});

      const startRes = await mcp.request('tools/call', {
        name: 'start_playground',
        arguments: { cms: 'wp', version: wp, php, autoMount: pluginDir },
      });
      mcpStartMs = startRes.durationMs;
      mcpBytes += startRes.rawBytes;
      const startData = JSON.parse(startRes.result.content[0].text);
      const instanceId = startData.id;

      for (let rev = 1; rev <= 3; rev++) {
        writeBenchPlugin(pluginDir, rev);
        // Fetch summary (for compact agent context) + verify full or summary
        const fetchRes = await mcp.request('tools/call', {
          name: 'fetch_page',
          arguments: { id: instanceId, path: '/', format: 'summary' },
        });
        mcpEditLatencies.push(fetchRes.durationMs);
        mcpBytes += fetchRes.rawBytes;
        const page = JSON.parse(fetchRes.result.content[0].text);
        if (page.status === 200 && Array.isArray(page.phpErrors) && page.phpErrors.length === 0) {
          mcpVerifiedCount++;
        }
      }

      const stopRes = await mcp.request('tools/call', {
        name: 'stop_playground',
        arguments: { id: instanceId },
      });
      mcpBytes += stopRes.rawBytes;
    } finally {
      await mcp.close();
    }
    const mcpTotalMs = Number((performance.now() - mcpLoopStart).toFixed(1));

    // Pattern 2: cms-playground fetch (one-shot stateless CLI with --summary --json)
    console.log('    - Pattern 2: @cms-playground/cli one-shot `fetch / --summary --json` (3x)...');
    const fetchLoopStart = performance.now();
    const fetchEditLatencies = [];
    let fetchBytes = 0;
    let fetchVerifiedCount = 0;

    for (let rev = 1; rev <= 3; rev++) {
      writeBenchPlugin(pluginDir, rev);
      const run = await runCommandTimed('node', [
        CMS_CLI_BIN,
        'fetch',
        '/',
        `--wp=${wp}`,
        `--php=${php}`,
        `--auto-mount=${pluginDir}`,
        '--summary',
        '--json',
      ]);
      fetchEditLatencies.push(run.durationMs);
      fetchBytes += Buffer.byteLength(run.stdout, 'utf8');
      try {
        const parsed = JSON.parse(run.stdout);
        const payload = parsed.data ?? parsed;
        if (payload.status === 200 && Array.isArray(payload.phpErrors) && payload.phpErrors.length === 0) {
          fetchVerifiedCount++;
        }
      } catch {
        // ignore
      }
    }
    const fetchTotalMs = Number((performance.now() - fetchLoopStart).toFixed(1));

    // Pattern 3a: @wp-playground/cli stateless per-edit (spawn server -> poll -> fetch raw HTML -> kill) x3
    console.log('    - Pattern 3a: @wp-playground/cli stateless per-edit (3x boot + raw HTML fetch)...');
    const wpStatelessStart = performance.now();
    const wpStatelessLatencies = [];
    let wpStatelessBytes = 0;
    let wpStatelessVerified = 0;

    for (let rev = 1; rev <= 3; rev++) {
      writeBenchPlugin(pluginDir, rev);
      const tEdit = performance.now();
      const port = await getFreePort();
      const srv = await spawnAndWaitReady({
        command: 'node',
        args: [wpCliBin, 'server', `--wp=${wp}`, `--php=${php}`, `--port=${port}`, '--workers=1', `--auto-mount=${pluginDir}`],
        port,
      });
      try {
        const res = await fetch(`${srv.url}/`);
        const html = await res.text();
        wpStatelessBytes += Buffer.byteLength(html, 'utf8');
        if (res.status === 200 && html.includes(`bench-agent-rev" content="${rev}"`)) {
          wpStatelessVerified++;
        }
      } finally {
        await srv.stop();
      }
      wpStatelessLatencies.push(Number((performance.now() - tEdit).toFixed(1)));
    }
    const wpStatelessTotalMs = Number((performance.now() - wpStatelessStart).toFixed(1));

    // Pattern 3b: @wp-playground/cli stateful background server (1x boot + 3x raw HTML fetch)
    console.log('    - Pattern 3b: @wp-playground/cli stateful background server (1x boot + 3x raw HTML fetch)...');
    writeBenchPlugin(pluginDir, 1);
    const wpStatefulStart = performance.now();
    const wpStatefulLatencies = [];
    let wpStatefulBytes = 0;
    let wpStatefulVerified = 0;
    let wpStatefulBootMs = 0;

    const port = await getFreePort();
    const srv = await spawnAndWaitReady({
      command: 'node',
      args: [wpCliBin, 'server', `--wp=${wp}`, `--php=${php}`, `--port=${port}`, '--workers=1', `--auto-mount=${pluginDir}`],
      port,
    });
    wpStatefulBootMs = srv.readyMs;
    try {
      for (let rev = 1; rev <= 3; rev++) {
        writeBenchPlugin(pluginDir, rev);
        const tEdit = performance.now();
        const res = await fetch(`${srv.url}/`);
        const html = await res.text();
        wpStatefulLatencies.push(Number((performance.now() - tEdit).toFixed(1)));
        wpStatefulBytes += Buffer.byteLength(html, 'utf8');
        if (res.status === 200 && html.includes(`bench-agent-rev" content="${rev}"`)) {
          wpStatefulVerified++;
        }
      }
    } finally {
      await srv.stop();
    }
    const wpStatefulTotalMs = Number((performance.now() - wpStatefulStart).toFixed(1));

    results.editVerifyLoop3x = {
      cmsPlaygroundMcpStateful: {
        bootMs: mcpStartMs,
        perEditVerifyMs: stats(mcpEditLatencies),
        totalLoopMs: mcpTotalMs,
        verifiedEdits: mcpVerifiedCount,
        totalResponseBytes: mcpBytes,
        estResponseTokens: estTokens(mcpBytes),
      },
      cmsPlaygroundFetchStateless: {
        perEditVerifyMs: stats(fetchEditLatencies),
        totalLoopMs: fetchTotalMs,
        verifiedEdits: fetchVerifiedCount,
        totalResponseBytes: fetchBytes,
        estResponseTokens: estTokens(fetchBytes),
      },
      wpPlaygroundStateless: {
        perEditVerifyMs: stats(wpStatelessLatencies),
        totalLoopMs: wpStatelessTotalMs,
        verifiedEdits: wpStatelessVerified,
        totalResponseBytes: wpStatelessBytes,
        estResponseTokens: estTokens(wpStatelessBytes),
      },
      wpPlaygroundStateful: {
        bootMs: wpStatefulBootMs,
        perEditVerifyMs: stats(wpStatefulLatencies),
        totalLoopMs: wpStatefulTotalMs,
        verifiedEdits: wpStatefulVerified,
        totalResponseBytes: wpStatefulBytes,
        estResponseTokens: estTokens(wpStatefulBytes),
      },
    };
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }

  return results;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const wpCliBin = findWpPlaygroundCli(opts.wpCli);

  const cmsCorePkg = JSON.parse(readFileSync(join(REPO_ROOT, 'packages/core/package.json'), 'utf8'));
  const cmsCliPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'packages/cli/package.json'), 'utf8'));
  const wpCliPkg = JSON.parse(readFileSync(join(dirname(wpCliBin), 'package.json'), 'utf8'));

  const envMeta = {
    timestamp: new Date().toISOString(),
    os: `${platform()} ${release()}`,
    cpu: `${cpus()[0]?.model ?? 'unknown'} (${cpus().length} cores)`,
    memoryGb: Number((totalmem() / 1024 ** 3).toFixed(1)),
    node: process.version,
    phpVersion: opts.php,
    wpVersion: opts.wp,
    targets: {
      cmsPlaygroundCli: {
        version: cmsCliPkg.version,
        phpWasmNode: cmsCorePkg.dependencies['@php-wasm/node'],
      },
      wpPlaygroundCli: {
        version: wpCliPkg.version,
        phpWasmNode: wpCliPkg.dependencies['@php-wasm/node'] ?? 'bundled',
        bin: wpCliBin,
      },
    },
  };

  console.log('=== Benchmark Environment ===');
  console.log(`OS: ${envMeta.os} | CPU: ${envMeta.cpu} | RAM: ${envMeta.memoryGb} GB | Node: ${envMeta.node}`);
  console.log(`PHP: ${opts.php} | WP: ${opts.wp}`);
  console.log(`@cms-playground/cli: v${cmsCliPkg.version} (@php-wasm/node ${cmsCorePkg.dependencies['@php-wasm/node']})`);
  console.log(`@wp-playground/cli:  v${wpCliPkg.version} (${wpCliBin})`);

  const targets = [
    {
      id: 'cmsPlayground',
      label: '@cms-playground/cli (--wp)',
      command: 'node',
      serverArgs: (port) => [CMS_CLI_BIN, 'start', `--wp=${opts.wp}`, `--php=${opts.php}`, `--port=${port}`, '--quiet'],
      blueprintArgs: (bpPath) => [CMS_CLI_BIN, 'run-blueprint', `--wp=${opts.wp}`, `--php=${opts.php}`, `--blueprint=${bpPath}`, '--quiet'],
      coldEnv: (dir) => ({ CMS_PLAYGROUND_CACHE_DIR: join(dir, 'cms-cache') }),
    },
    {
      id: 'wpPlaygroundW1',
      label: '@wp-playground/cli (workers=1)',
      command: 'node',
      serverArgs: (port) => [wpCliBin, 'server', `--wp=${opts.wp}`, `--php=${opts.php}`, `--port=${port}`, '--workers=1', '--verbosity=quiet'],
      blueprintArgs: (bpPath) => [wpCliBin, 'run-blueprint', `--wp=${opts.wp}`, `--php=${opts.php}`, `--blueprint=${bpPath}`, '--verbosity=quiet'],
      coldEnv: (dir) => ({ HOME: dir, XDG_CACHE_HOME: join(dir, '.cache'), TMPDIR: join(dir, 'tmp') }),
    },
    {
      id: 'wpPlaygroundDefault',
      label: '@wp-playground/cli (default workers)',
      command: 'node',
      serverArgs: (port) => [wpCliBin, 'server', `--wp=${opts.wp}`, `--php=${opts.php}`, `--port=${port}`, '--verbosity=quiet'],
      blueprintArgs: null, // identical to run-blueprint above
      coldEnv: (dir) => ({ HOME: dir, XDG_CACHE_HOME: join(dir, '.cache'), TMPDIR: join(dir, 'tmp') }),
    },
  ];

  const report = {
    meta: envMeta,
    coldBoot: {},
    warmBoot: {},
    httpSequential: {},
    httpConcurrency: {},
    blueprint: {},
    agentWorkflows: {},
  };

  // Suite 1a: Cold boot (isolated empty cache)
  if (!opts.skipCold) {
    console.log('\n=== Suite 1a: Cold Boot (Empty Cache) ===');
    for (const target of targets) {
      if (target.id === 'wpPlaygroundDefault') continue; // avoid redundant WP download; default workers tested warm
      const coldDir = mkdtempSync(join(tmpdir(), `bench-cold-${target.id}-`));
      mkdirSync(join(coldDir, 'tmp'), { recursive: true });
      const port = await getFreePort();
      console.log(`  Running cold boot: ${target.label}...`);
      try {
        const srv = await spawnAndWaitReady({
          command: target.command,
          args: target.serverArgs(port),
          port,
          env: target.coldEnv(coldDir),
          timeoutMs: 240_000,
        });
        const peakRssMb = srv.getPeakRssMb();
        const { stopMs } = await srv.stop();
        report.coldBoot[target.id] = { readyMs: srv.readyMs, stopMs, peakRssMb };
        console.log(`    -> ready: ${srv.readyMs}ms | stop: ${stopMs}ms | peak RSS: ${peakRssMb} MB`);
      } finally {
        rmSync(coldDir, { recursive: true, force: true });
      }
    }
  }

  // Suite 1b: Warm boot (populated cache, N runs)
  console.log(`\n=== Suite 1b: Warm Boot (${opts.warmRuns} runs each) ===`);
  for (const target of targets) {
    console.log(`  Warming cache & benchmarking: ${target.label}...`);
    // 1 priming run to ensure cache is populated
    {
      const p = await getFreePort();
      const s = await spawnAndWaitReady({ command: target.command, args: target.serverArgs(p), port: p });
      await s.stop();
    }

    const readyTimes = [];
    const stopTimes = [];
    const peakRss = [];

    for (let i = 0; i < opts.warmRuns; i++) {
      const port = await getFreePort();
      const srv = await spawnAndWaitReady({
        command: target.command,
        args: target.serverArgs(port),
        port,
      });
      readyTimes.push(srv.readyMs);
      peakRss.push(srv.getPeakRssMb());
      const { stopMs } = await srv.stop();
      stopTimes.push(stopMs);
      console.log(`    run ${i + 1}: ready=${srv.readyMs}ms stop=${stopMs}ms rss=${srv.getPeakRssMb()}MB`);
    }

    report.warmBoot[target.id] = {
      readyMs: stats(readyTimes),
      stopMs: stats(stopTimes),
      peakRssMb: stats(peakRss),
    };
  }

  // Suite 2 & 3: Sequential HTTP & Concurrency on a single warm server per target
  const routes = [
    { name: 'home', path: '/' },
    { name: 'login', path: '/wp-login.php' },
    { name: 'restPosts', path: '/?rest_route=/wp/v2/posts' },
    { name: 'restPretty', path: '/wp-json/wp/v2/posts' },
    { name: 'staticJquery', path: '/wp-includes/js/jquery/jquery.min.js' },
  ];

  console.log(`\n=== Suite 2 & 3: HTTP Sequential (${opts.httpRuns} reqs/route) & Concurrency (c=1,4,8) ===`);
  for (const target of targets) {
    console.log(`  Benchmarking HTTP: ${target.label}...`);
    const port = await getFreePort();
    const srv = await spawnAndWaitReady({
      command: target.command,
      args: target.serverArgs(port),
      port,
    });

    try {
      report.httpSequential[target.id] = await benchSequentialRoutes(srv.url, routes, opts.httpRuns);
      for (const r of routes) {
        const res = report.httpSequential[target.id][r.name];
        console.log(`    ${r.name.padEnd(13)} (${res.status}): p50=${res.latencyMs.p50}ms p95=${res.latencyMs.p95}ms mean=${res.latencyMs.mean}ms (${res.bodyBytes} B)`);
      }

      report.httpConcurrency[target.id] = await benchConcurrency(
        srv.url,
        '/',
        [1, 4, 8],
        32,
        () => srv.sampleRssNow()
      );
      report.httpConcurrency[target.id].peakRssMb = srv.getPeakRssMb();
      for (const level of ['c1', 'c4', 'c8']) {
        const c = report.httpConcurrency[target.id][level];
        console.log(`    concurrency ${level}: ${c.reqPerSec} req/s | p50=${c.latencyMs.p50}ms p95=${c.latencyMs.p95}ms | errors=${c.errors}`);
      }
      console.log(`    peak RSS under load: ${srv.getPeakRssMb()} MB`);
    } finally {
      await srv.stop();
    }
  }

  // Suite 4: Headless Blueprint execution
  console.log(`\n=== Suite 4: Headless Blueprint Execution (${opts.warmRuns} runs each) ===`);
  const bpDir = mkdtempSync(join(tmpdir(), 'bench-bp-'));
  const cmsBpPath = join(bpDir, 'blueprint-cms.json');
  const wpBpPath = join(bpDir, 'blueprint-wp.json');
  writeFileSync(
    cmsBpPath,
    JSON.stringify({
      steps: [
        { step: 'defineWpConfigConsts', consts: { WP_DEBUG: false } },
        { step: 'setSiteOption', option: 'blogname', value: 'Benchmark Site' },
      ],
    })
  );
  writeFileSync(
    wpBpPath,
    JSON.stringify({
      steps: [
        { step: 'defineWpConfigConsts', consts: { WP_DEBUG: false } },
        { step: 'setSiteOptions', options: { blogname: 'Benchmark Site' } },
      ],
    })
  );

  try {
    for (const target of targets) {
      if (!target.blueprintArgs) continue;
      const bpFile = target.id === 'cmsPlayground' ? cmsBpPath : wpBpPath;
      console.log(`  Running run-blueprint: ${target.label}...`);
      const times = [];
      const rss = [];
      for (let i = 0; i < opts.warmRuns; i++) {
        const run = await runCommandTimed(target.command, target.blueprintArgs(bpFile));
        if (run.code !== 0) {
          throw new Error(`run-blueprint failed for ${target.id} (code ${run.code}):\n${run.stderr.slice(-800)}`);
        }
        times.push(run.durationMs);
        rss.push(run.peakRssMb);
        console.log(`    run ${i + 1}: ${run.durationMs}ms (peak RSS ${run.peakRssMb} MB)`);
      }
      report.blueprint[target.id] = {
        durationMs: stats(times),
        peakRssMb: stats(rss),
      };
    }
  } finally {
    rmSync(bpDir, { recursive: true, force: true });
  }

  // Suite 5: Agent-workflow benchmarks
  report.agentWorkflows = await runAgentBenchmarks({ wpCliBin, php: opts.php, wp: opts.wp });

  mkdirSync(dirname(opts.output), { recursive: true });
  writeFileSync(opts.output, JSON.stringify(report, null, 2));
  console.log(`\nResults written to ${opts.output}`);
}

main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
