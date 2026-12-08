// OS default browser launcher (`--open`) with automatic suppression in CI and agent modes.

import { spawn } from 'node:child_process';

/**
 * Resolves the platform-specific browser launch command and argument list.
 */
export function resolveOpenCommand(url, platform = process.platform) {
  if (platform === 'darwin') {
    return { command: 'open', args: [url] };
  }
  if (platform === 'win32') {
    return { command: 'cmd', args: ['/c', 'start', '', url] };
  }
  return { command: 'xdg-open', args: [url] };
}

/**
 * Opens `url` in the user's default browser unless running in CI/agent/JSON mode.
 */
export function openInBrowser(
  url,
  {
    env = process.env,
    agentMode = false,
    json = false,
    platform = process.platform,
    spawnImpl = spawn,
  } = {}
) {
  if (!url) {
    return { opened: false, reason: 'missing_url' };
  }

  const isEnvAgent = env?.CMS_PLAYGROUND_AGENT === '1' || env?.CI === '1';
  if (agentMode || isEnvAgent || json) {
    return { opened: false, reason: 'agent_mode' };
  }

  const { command, args } = resolveOpenCommand(url, platform);
  try {
    const child = spawnImpl(command, args, {
      detached: true,
      stdio: 'ignore',
    });
    child?.unref?.();
    return { opened: true, command, args };
  } catch (error) {
    return { opened: false, reason: 'spawn_failed', error: error?.message ?? String(error) };
  }
}
