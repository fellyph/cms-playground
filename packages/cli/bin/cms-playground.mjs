#!/usr/bin/env node

import { isAgentMode, run, wantsJsonOutput } from '../src/runner.js';
import { formatError, resolveColorSupport } from '../src/ui.js';

const argv = process.argv.slice(2);
const jsonMode = wantsJsonOutput(argv, process.env);

function stderrColorEnabled() {
  return resolveColorSupport({
    env: process.env,
    isTTY: Boolean(process.stderr?.isTTY),
    agentMode: isAgentMode(process.env),
  });
}

function flushAndExit(code) {
  let pending = 2;
  const done = () => {
    pending -= 1;
    if (pending === 0) {
      process.exit(code);
    }
  };
  process.stdout.write('', done);
  process.stderr.write('', done);
}

const onCancel = async (signal) => {
  const { EXIT_CODES, PlaygroundError, toErrorPayload } = await import('@cms-playground/core');
  const err = new PlaygroundError(`Command cancelled by ${signal}`, {
    code: 'cancelled',
    exitCode: EXIT_CODES.CANCELLED,
    retryable: false,
  });

  if (jsonMode) {
    process.stderr.write(`${JSON.stringify(toErrorPayload(err))}\n`);
  } else {
    process.stderr.write(`${formatError(err, { color: stderrColorEnabled() })}\n`);
  }

  flushAndExit(EXIT_CODES.CANCELLED);
};

process.once('SIGINT', onCancel);
process.once('SIGTERM', onCancel);

try {
  const exitCode = await run(argv);

  process.off('SIGINT', onCancel);
  process.off('SIGTERM', onCancel);

  if (typeof exitCode === 'number') {
    flushAndExit(exitCode);
  }
} catch (error) {
  process.off('SIGINT', onCancel);
  process.off('SIGTERM', onCancel);

  const { classifyError, toErrorPayload } = await import('@cms-playground/core');
  const classified = classifyError(error);

  if (jsonMode) {
    process.stderr.write(`${JSON.stringify(toErrorPayload(classified))}\n`);
  } else {
    process.stderr.write(`${formatError(classified, { color: stderrColorEnabled() })}\n`);
  }

  flushAndExit(classified.exitCode);
}
