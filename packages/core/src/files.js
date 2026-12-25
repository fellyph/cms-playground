// Host filesystem helpers shared by the caches, publishers, adapters and CLI.

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Writes a file through a temporary sibling and a rename, creating parent directories if needed.
 * `options` accepts what `writeFileSync` accepts. A `mode` is applied regardless of the umask.
 */
export function writeFileAtomic(destPath, data, options) {
  mkdirSync(dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, data, options);
    if (options?.mode !== undefined && process.platform !== 'win32') {
      chmodSync(tmpPath, options.mode);
    }
    renameSync(tmpPath, destPath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {}
    throw error;
  }
}

/**
 * Gives the user read, write and traverse access to every entry under `dir`
 * (needed for CMSs like Drupal that chmod sites/default to 0555). Best effort.
 */
export function makeTreeUserWritable(dir) {
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) {
        continue;
      }
      const needed = stat.isDirectory() ? 0o700 : 0o600;
      if ((stat.mode & needed) !== needed) {
        chmodSync(current, (stat.mode & 0o777) | needed);
      }
      if (stat.isDirectory()) {
        for (const name of readdirSync(current)) {
          stack.push(join(current, name));
        }
      }
    } catch {}
  }
}

/**
 * Deletes a directory, fixing permissions first when a plain delete fails.
 */
export function removeDirForce(dir) {
  if (!dir || !existsSync(dir)) {
    return;
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    makeTreeUserWritable(dir);
    rmSync(dir, { recursive: true, force: true });
  }
}
