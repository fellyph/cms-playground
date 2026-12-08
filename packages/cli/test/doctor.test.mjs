import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { EXIT_CODES, PlaygroundError } from '@cms-playground/core';
import { formatDoctorText, run, runDoctorChecks } from '../src/cli.js';

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'cms-playground-doctor-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

async function captureLogs(fn) {
  const lines = [];
  const origLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    const result = await fn();
    return { result, output: lines.join('\n') };
  } finally {
    console.log = origLog;
  }
}

describe('@cms-playground/cli doctor and --dry-run', () => {
  it('runs ordered preflight checks and detects auto-mount in CWD', async () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, 'my-plugin.php'),
      '<?php\n/**\n * Plugin Name: Doctor Plugin\n */\n'
    );

    const report = await runDoctorChecks({
      cwd: dir,
      port: 0,
      resolveCacheRootImpl: () => join(dir, 'cache'),
    });

    assert.equal(report.ok, true);
    assert.deepEqual(
      report.checks.map((c) => c.name),
      ['node', 'php-wasm', 'cache', 'port', 'auto-mount']
    );
    assert.equal(report.checks[4].details.detected, true);
    assert.equal(report.checks[4].details.cms, 'wp');

    const unsupportedNode = await runDoctorChecks({
      cwd: dir,
      port: 0,
      nodeVersion: '20.0.0',
      resolveCacheRootImpl: () => join(dir, 'cache'),
    });
    assert.equal(unsupportedNode.ok, false);
    assert.equal(unsupportedNode.checks[0].ok, false);

    const text = formatDoctorText(report);
    assert.match(text, /All preflight checks passed/);
  });

  it('returns ok=false and exits 1 when requested port is already in use', async () => {
    const dir = makeTempDir();
    const blocker = http.createServer((_req, res) => res.end('busy'));
    await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
    const busyPort = blocker.address().port;

    try {
      const { result, output } = await captureLogs(() =>
        run(['doctor', `--cwd=${dir}`, `--port=${busyPort}`, '--json'])
      );
      assert.equal(result, EXIT_CODES.UNKNOWN);
      const parsed = JSON.parse(output).data;
      assert.equal(parsed.ok, false);
      const portCheck = parsed.checks.find((c) => c.name === 'port');
      assert.equal(portCheck.ok, false);
      assert.equal(portCheck.details.code, 'EADDRINUSE');

      const humanOk = await captureLogs(() =>
        run(['doctor', `--cwd=${dir}`, '--port=0'])
      );
      assert.equal(humanOk.result, EXIT_CODES.OK);
      assert.match(humanOk.output, /CMS Playground Doctor/);
    } finally {
      await new Promise((r) => {
        blocker.close(() => r());
        blocker.closeAllConnections?.();
      });
    }
  });

  it('supports start --auto-mount --dry-run and run-blueprint --dry-run without booting PHP-WASM', async () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, 'demo-plugin.php'),
      '<?php\n/**\n * Plugin Name: Demo Plugin\n */\n'
    );
    const bpPath = join(dir, 'bp.json');
    writeFileSync(
      bpPath,
      JSON.stringify({
        steps: [{ step: 'setSiteOption', option: 'blogname', value: 'Dry Run' }],
      })
    );

    const startDry = await captureLogs(() =>
      run(['start', '--wp', '--auto-mount', `--blueprint=${bpPath}`, `--cwd=${dir}`, '--dry-run', '--json'])
    );
    assert.equal(startDry.result, EXIT_CODES.OK);
    const startPayload = JSON.parse(startDry.output).data;
    assert.equal(startPayload.dryRun, true);
    assert.equal(startPayload.cms, 'wp');
    assert.equal(startPayload.autoMount.kind, 'wp-plugin');
    assert.equal(startPayload.blueprint.stepsCount, 1);

    const bpDry = await captureLogs(() =>
      run(['run-blueprint', '--wp', `--blueprint=${bpPath}`, '--dry-run', '--json'])
    );
    assert.equal(bpDry.result, EXIT_CODES.OK);
    const bpPayload = JSON.parse(bpDry.output).data;
    assert.equal(bpPayload.dryRun, true);
    assert.equal(bpPayload.valid, true);
    assert.equal(bpPayload.stepsCount, 1);

    const badBp = join(dir, 'bad.json');
    writeFileSync(badBp, JSON.stringify({ steps: [{ step: 'missingStep' }] }));
    await assert.rejects(
      () => run(['run-blueprint', '--wp', `--blueprint=${badBp}`, '--dry-run']),
      (err) => err instanceof PlaygroundError && err.code === 'invalid_blueprint_step' && err.exitCode === EXIT_CODES.VALIDATION
    );
  });
});
