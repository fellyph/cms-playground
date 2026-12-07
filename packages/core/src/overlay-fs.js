// Copy-on-write Emscripten OverlayFS mount handler for @php-wasm/node.
// Mounts an immutable lower directory with O(1) startup and redirects all writes
// (including SQLite O_RDWR/ftruncate, config updates, and deletes) to a tiny ephemeral upper directory.

import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  futimesSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statfsSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';

const MAX_CACHED_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_CACHE_BYTES = 64 * 1024 * 1024;

const WRITE_FLAGS_MASK =
  fsConstants.O_WRONLY |
  fsConstants.O_RDWR |
  fsConstants.O_CREAT |
  fsConstants.O_TRUNC |
  fsConstants.O_APPEND;

function ancestorsOf(relPath) {
  const parts = relPath.split('/');
  const out = [];
  for (let i = 1; i < parts.length; i++) {
    out.push(parts.slice(0, i).join('/'));
  }
  return out;
}

/**
 * Ensures every entry under `dir` is user-writable before recursive deletion
 * (needed for CMSs like Drupal that chmod sites/default to 0555).
 */
export function removeDirForce(dir) {
  if (!dir || !existsSync(dir)) {
    return;
  }
  try {
    rmSync(dir, { recursive: true, force: true });
    return;
  } catch {
    // Fall through to chmod + retry on EACCES/EPERM.
  }

  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isDirectory()) {
        chmodSync(current, (stat.mode & 0o777) | 0o700);
        for (const name of readdirSync(current)) {
          stack.push(join(current, name));
        }
      } else {
        chmodSync(current, (stat.mode & 0o777) | 0o600);
      }
    } catch {
      // Best-effort permission fix before rmSync.
    }
  }
  rmSync(dir, { recursive: true, force: true });
}

function makeSyntheticStat({ mode, size, mtimeMs, isDir }) {
  const date = new Date(mtimeMs || 0);
  const blksize = 4096;
  const blocks = Math.ceil((size || 0) / 512);
  return {
    dev: 1,
    mode,
    nlink: isDir ? 2 : 1,
    uid: 0,
    gid: 0,
    rdev: 0,
    size: size || 0,
    atime: date,
    mtime: date,
    ctime: date,
    mtimeMs: mtimeMs || 0,
    blksize,
    blocks,
    isFile: () => !isDir,
    isDirectory: () => isDir,
    isSymbolicLink: () => false,
  };
}

/**
 * Creates a mount handler compatible with `php.mount(vfsPath, handler)` that overlays
 * an ephemeral writable `upperDir` on top of an immutable read-only `lowerDir`.
 */
export function createOverlayFsMountHandler(lowerDir, upperDir, { preloadedPack = null, recorder = null } = {}) {
  const lowerRoot = realpathSync(lowerDir);
  mkdirSync(upperDir, { recursive: true });
  const upperRoot = realpathSync(upperDir);

  return function mountOverlayFs(_php, FS, vfsMountPoint) {
    const NODEFS = FS.filesystems.NODEFS;
    const whiteouts = new Set();
    const opaqueDirs = new Set();
    const upperPaths = new Set(['']);
    const lowerStatCache = new Map();
    const lowerDirCache = new Map();
    const lowerContentCache = new Map();
    let cachedContentBytes = 0;

    if (preloadedPack) {
      for (const [rel, mode, mtimeMs] of preloadedPack.dirs) {
        lowerStatCache.set(rel, makeSyntheticStat({ mode, size: 64, mtimeMs, isDir: true }));
      }
      for (const [rel, mode, size, mtimeMs, offset] of preloadedPack.files) {
        lowerStatCache.set(rel, makeSyntheticStat({ mode, size, mtimeMs, isDir: false }));
        const slice = preloadedPack.data.subarray(offset, offset + size);
        lowerContentCache.set(rel, slice);
        cachedContentBytes += size;
      }
      for (const miss of preloadedPack.misses) {
        if (!lowerStatCache.has(miss)) {
          lowerStatCache.set(miss, null);
        }
      }
      for (const [rel, entries] of preloadedPack.dirEntries) {
        lowerDirCache.set(rel, entries);
      }
    }

    function markUpperPath(relPath) {
      if (!relPath) {
        return;
      }
      upperPaths.add(relPath);
      for (const anc of ancestorsOf(relPath)) {
        upperPaths.add(anc);
      }
    }

    function relPathOf(node) {
      if (node._cowRel !== undefined) {
        return node._cowRel;
      }
      const parts = [];
      let cur = node;
      while (cur.parent !== cur) {
        parts.push(cur.name);
        cur = cur.parent;
      }
      parts.reverse();
      const rel = parts.join('/');
      node._cowRel = rel;
      return rel;
    }

    function joinRel(parentRel, name) {
      return parentRel ? `${parentRel}/${name}` : name;
    }

    function isHiddenFromLower(relPath) {
      if (!relPath) {
        return false;
      }
      if (whiteouts.has(relPath)) {
        return true;
      }
      for (const anc of ancestorsOf(relPath)) {
        if (whiteouts.has(anc) || opaqueDirs.has(anc)) {
          return true;
        }
      }
      return false;
    }

    const isPosixSep = sep === '/';

    function upperHostPath(relPath) {
      if (!relPath) return upperRoot;
      return isPosixSep ? `${upperRoot}/${relPath}` : join(upperRoot, relPath);
    }

    function lowerHostPath(relPath) {
      if (!relPath) return lowerRoot;
      return isPosixSep ? `${lowerRoot}/${relPath}` : join(lowerRoot, relPath);
    }

    function getUpperStat(relPath) {
      if (!upperPaths.has(relPath)) {
        return null;
      }
      if (relPath && whiteouts.has(relPath)) {
        return null;
      }
      try {
        return lstatSync(upperHostPath(relPath));
      } catch {
        upperPaths.delete(relPath);
        return null;
      }
    }

    function getLowerStatRaw(relPath) {
      if (lowerStatCache.has(relPath)) {
        return lowerStatCache.get(relPath);
      }
      let stat = null;
      try {
        stat = lstatSync(lowerHostPath(relPath));
      } catch {
        stat = null;
      }
      lowerStatCache.set(relPath, stat);
      if (recorder) {
        if (stat === null) {
          recorder.misses.add(relPath);
        } else if (stat.isDirectory()) {
          recorder.dirs.set(relPath, { mode: stat.mode, mtimeMs: Math.trunc(stat.mtimeMs) });
        }
      }
      return stat;
    }

    function getLowerStat(relPath) {
      if (isHiddenFromLower(relPath)) {
        return null;
      }
      return getLowerStatRaw(relPath);
    }

    function resolveEntry(relPath) {
      const uStat = getUpperStat(relPath);
      if (uStat) {
        return { layer: 'upper', hostPath: upperHostPath(relPath), stat: uStat };
      }
      const lStat = getLowerStat(relPath);
      if (lStat) {
        return { layer: 'lower', hostPath: lowerHostPath(relPath), stat: lStat };
      }
      return null;
    }

    function toEmscriptenMode(mode) {
      if (NODEFS.isWindows) {
        return mode | ((mode & 292) >> 2);
      }
      return mode;
    }

    function copyUp(relPath) {
      const uPath = upperHostPath(relPath);
      if (!relPath) {
        return upperRoot;
      }
      if (upperPaths.has(relPath) && existsSync(uPath)) {
        whiteouts.delete(relPath);
        return uPath;
      }

      mkdirSync(dirname(uPath), { recursive: true });
      const lStat = getLowerStat(relPath);
      if (lStat) {
        const lPath = lowerHostPath(relPath);
        if (lStat.isDirectory()) {
          mkdirSync(uPath, { recursive: true });
        } else if (lStat.isSymbolicLink()) {
          symlinkSync(readlinkSync(lPath), uPath);
        } else {
          copyFileSync(lPath, uPath);
          try {
            chmodSync(uPath, (lStat.mode & 0o777) | 0o600);
          } catch {}
        }
      }
      markUpperPath(relPath);
      whiteouts.delete(relPath);
      return uPath;
    }

    function copyUpTree(relPath) {
      const lStat = getLowerStat(relPath);
      if (!lStat) {
        return copyUp(relPath);
      }
      if (!lStat.isDirectory()) {
        return copyUp(relPath);
      }
      const uPath = upperHostPath(relPath);
      mkdirSync(uPath, { recursive: true });
      for (const name of listMergedEntries(relPath)) {
        copyUpTree(joinRel(relPath, name));
      }
      whiteouts.delete(relPath);
      return uPath;
    }

    function getLowerEntries(relPath) {
      if (opaqueDirs.has(relPath) || isHiddenFromLower(relPath)) {
        return [];
      }
      if (lowerDirCache.has(relPath)) {
        return lowerDirCache.get(relPath);
      }
      let entries = [];
      try {
        entries = readdirSync(lowerHostPath(relPath));
      } catch {
        entries = [];
      }
      lowerDirCache.set(relPath, entries);
      if (recorder) {
        recorder.dirEntries.set(relPath, entries);
      }
      return entries;
    }

    function listMergedEntries(relPath) {
      const names = new Set();
      for (const name of getLowerEntries(relPath)) {
        const childRel = joinRel(relPath, name);
        if (!whiteouts.has(childRel)) {
          names.add(name);
        }
      }
      if (upperPaths.has(relPath)) {
        try {
          for (const name of readdirSync(upperHostPath(relPath))) {
            const childRel = joinRel(relPath, name);
            if (!whiteouts.has(childRel)) {
              names.add(name);
            }
          }
        } catch {
          // Upper dir does not exist yet for this path.
        }
      }
      return Array.from(names);
    }

    function getLowerContent(relPath, stat) {
      if (lowerContentCache.has(relPath)) {
        return lowerContentCache.get(relPath);
      }
      if (stat.size > MAX_CACHED_FILE_BYTES) {
        return null;
      }
      const buf = readFileSync(lowerHostPath(relPath));
      if (recorder && stat.isFile()) {
        recorder.files.set(relPath, {
          mode: stat.mode,
          size: buf.length,
          mtimeMs: Math.trunc(stat.mtimeMs),
          buf,
        });
      }
      if (cachedContentBytes + buf.length <= MAX_TOTAL_CACHE_BYTES) {
        lowerContentCache.set(relPath, buf);
        cachedContentBytes += buf.length;
      }
      return buf;
    }

    const OVERLAYFS = {
      mount() {
        const rootStat = lstatSync(lowerRoot);
        return OVERLAYFS.createNode(null, '/', toEmscriptenMode(rootStat.mode), 0);
      },

      createNode(parent, name, mode, dev, relPath) {
        if (!FS.isDir(mode) && !FS.isFile(mode) && !FS.isLink(mode)) {
          throw new FS.ErrnoError(28);
        }
        const node = FS.createNode(parent, name, mode, dev);
        node.node_ops = OVERLAYFS.node_ops;
        node.stream_ops = OVERLAYFS.stream_ops;
        if (relPath !== undefined) {
          node._cowRel = relPath;
        }
        return node;
      },

      node_ops: {
        getattr(node) {
          const rel = relPathOf(node);
          const entry = resolveEntry(rel);
          if (!entry) {
            throw new FS.ErrnoError(44); // ENOENT
          }
          return NODEFS.getattr(() => entry.stat, node);
        },

        setattr(node, attr) {
          if (attr.mode != null && attr.dontFollow) {
            throw new FS.ErrnoError(52);
          }
          const rel = relPathOf(node);
          const entry = resolveEntry(rel);
          if (!entry) {
            throw new FS.ErrnoError(44);
          }
          const uPath = copyUp(rel);
          NODEFS.setattr(
            uPath,
            node,
            attr,
            chmodSync,
            utimesSync,
            truncateSync,
            lstatSync
          );
        },

        lookup(parent, name) {
          const rel = joinRel(relPathOf(parent), name);
          const entry = resolveEntry(rel);
          if (!entry) {
            throw new FS.ErrnoError(44); // ENOENT
          }
          return OVERLAYFS.createNode(parent, name, toEmscriptenMode(entry.stat.mode), 0, rel);
        },

        mknod(parent, name, mode, dev) {
          const rel = joinRel(relPathOf(parent), name);
          const wasHiddenDir = FS.isDir(mode) && (whiteouts.has(rel) || getLowerStatRaw(rel)?.isDirectory());
          const node = OVERLAYFS.createNode(parent, name, mode, dev, rel);
          const uPath = upperHostPath(rel);

          NODEFS.tryFSOperation(() => {
            mkdirSync(dirname(uPath), { recursive: true });
            if (FS.isDir(node.mode)) {
              mkdirSync(uPath, { recursive: true });
              if (wasHiddenDir) {
                opaqueDirs.add(rel);
              }
            } else {
              writeFileSync(uPath, '', { mode: (node.mode & 0o777) | 0o600 });
            }
          });
          markUpperPath(rel);
          whiteouts.delete(rel);
          return node;
        },

        rename(oldNode, newDir, newName) {
          const oldRel = relPathOf(oldNode);
          const newRel = joinRel(relPathOf(newDir), newName);
          const oldEntry = resolveEntry(oldRel);
          if (!oldEntry) {
            throw new FS.ErrnoError(44);
          }

          NODEFS.tryFSOperation(() => {
            const oldUpper = copyUpTree(oldRel);
            const newUpper = upperHostPath(newRel);
            mkdirSync(dirname(newUpper), { recursive: true });
            if (existsSync(newUpper)) {
              removeDirForce(newUpper);
            }
            renameSync(oldUpper, newUpper);

            // Update upperPaths for renamed entry and any descendants.
            upperPaths.delete(oldRel);
            markUpperPath(newRel);
            const oldPrefix = `${oldRel}/`;
            for (const p of Array.from(upperPaths)) {
              if (p.startsWith(oldPrefix)) {
                upperPaths.delete(p);
                markUpperPath(`${newRel}/${p.slice(oldPrefix.length)}`);
              }
            }

            if (getLowerStatRaw(oldRel)) {
              whiteouts.add(oldRel);
            }
            whiteouts.delete(newRel);
            if (oldEntry.stat.isDirectory() && getLowerStatRaw(newRel)?.isDirectory()) {
              opaqueDirs.add(newRel);
            }
          });
          oldNode.name = newName;
          oldNode._cowRel = newRel;
        },

        unlink(parent, name) {
          const rel = joinRel(relPathOf(parent), name);
          const entry = resolveEntry(rel);
          if (!entry) {
            throw new FS.ErrnoError(44);
          }
          NODEFS.tryFSOperation(() => {
            const uPath = upperHostPath(rel);
            if (upperPaths.has(rel) && existsSync(uPath)) {
              unlinkSync(uPath);
            }
          });
          upperPaths.delete(rel);
          if (getLowerStatRaw(rel)) {
            whiteouts.add(rel);
          }
        },

        rmdir(parent, name) {
          const rel = joinRel(relPathOf(parent), name);
          const entry = resolveEntry(rel);
          if (!entry) {
            throw new FS.ErrnoError(44);
          }
          if (!entry.stat.isDirectory()) {
            throw new FS.ErrnoError(54); // ENOTDIR
          }
          if (listMergedEntries(rel).length > 0) {
            throw new FS.ErrnoError(55); // ENOTEMPTY
          }
          NODEFS.tryFSOperation(() => {
            const uPath = upperHostPath(rel);
            if (upperPaths.has(rel) && existsSync(uPath)) {
              rmdirSync(uPath);
            }
          });
          upperPaths.delete(rel);
          if (getLowerStatRaw(rel)) {
            whiteouts.add(rel);
            opaqueDirs.delete(rel);
          }
        },

        readdir(node) {
          const rel = relPathOf(node);
          const entry = resolveEntry(rel);
          if (!entry) {
            throw new FS.ErrnoError(44);
          }
          return ['.', '..', ...listMergedEntries(rel)];
        },

        symlink(parent, newName, oldPath) {
          const rel = joinRel(relPathOf(parent), newName);
          const uPath = upperHostPath(rel);
          NODEFS.tryFSOperation(() => {
            mkdirSync(dirname(uPath), { recursive: true });
            if (upperPaths.has(rel) && existsSync(uPath)) {
              unlinkSync(uPath);
            }
            symlinkSync(oldPath, uPath);
          });
          markUpperPath(rel);
          whiteouts.delete(rel);
        },

        readlink(node) {
          const rel = relPathOf(node);
          const entry = resolveEntry(rel);
          if (!entry) {
            throw new FS.ErrnoError(44);
          }
          return NODEFS.tryFSOperation(() => readlinkSync(entry.hostPath));
        },

        statfs() {
          const stats = NODEFS.tryFSOperation(() => statfsSync(upperRoot));
          stats.frsize = stats.bsize;
          return stats;
        },
      },

      stream_ops: {
        getattr(stream) {
          if (stream._cowStat) {
            return NODEFS.getattr(() => stream._cowStat, stream.node);
          }
          return NODEFS.getattr(() => fstatSync(stream.nfd), stream.node);
        },

        setattr(stream, attr) {
          if (stream._cowBuf) {
            const rel = relPathOf(stream.node);
            const uPath = copyUp(rel);
            NODEFS.setattr(uPath, stream.node, attr, chmodSync, utimesSync, truncateSync, lstatSync);
            return;
          }
          NODEFS.setattr(
            stream.nfd,
            stream.node,
            attr,
            fchmodSync,
            futimesSync,
            ftruncateSync,
            fstatSync
          );
        },

        open(stream) {
          const rel = relPathOf(stream.node);
          const nodeFlags = NODEFS.flagsForNode(stream.flags);
          const isWrite = (nodeFlags & WRITE_FLAGS_MASK) !== 0;

          stream.shared.refcount = 1;
          stream._cowBuf = null;
          stream._cowStat = null;
          stream.nfd = null;

          if (!isWrite) {
            const entry = resolveEntry(rel);
            if (!entry) {
              throw new FS.ErrnoError(44);
            }
            if (entry.layer === 'lower' && entry.stat.isFile()) {
              const cached = getLowerContent(rel, entry.stat);
              if (cached !== null) {
                stream._cowBuf = cached;
                stream._cowStat = entry.stat;
                return;
              }
            }
            NODEFS.tryFSOperation(() => {
              stream.nfd = openSync(entry.hostPath, nodeFlags);
            });
            return;
          }

          NODEFS.tryFSOperation(() => {
            const uPath = copyUp(rel);
            stream.nfd = openSync(uPath, nodeFlags);
          });
        },

        close(stream) {
          NODEFS.tryFSOperation(() => {
            if (--stream.shared.refcount === 0 && stream.nfd !== null) {
              closeSync(stream.nfd);
              stream.nfd = null;
            }
          });
        },

        dup(stream) {
          stream.shared.refcount++;
        },

        read(stream, buffer, offset, length, position) {
          if (stream._cowBuf) {
            const pos = position ?? stream.position;
            if (pos >= stream._cowBuf.length || length <= 0) {
              return 0;
            }
            const toRead = Math.min(length, stream._cowBuf.length - pos);
            buffer.set(stream._cowBuf.subarray(pos, pos + toRead), offset);
            return toRead;
          }
          return NODEFS.tryFSOperation(() =>
            readSync(stream.nfd, new Int8Array(buffer.buffer, offset, length), 0, length, position)
          );
        },

        write(stream, buffer, offset, length, position) {
          return NODEFS.tryFSOperation(() =>
            writeSync(stream.nfd, new Int8Array(buffer.buffer, offset, length), 0, length, position)
          );
        },

        llseek(stream, offset, whence) {
          let position = offset;
          if (whence === 1) {
            position += stream.position;
          } else if (whence === 2 && FS.isFile(stream.node.mode)) {
            if (stream._cowBuf) {
              position += stream._cowBuf.length;
            } else {
              NODEFS.tryFSOperation(() => {
                position += fstatSync(stream.nfd).size;
              });
            }
          }
          if (position < 0) {
            throw new FS.ErrnoError(28);
          }
          return position;
        },

        mmap(stream, length, position, prot, flags) {
          if (stream.nfd === null && stream._cowBuf) {
            const rel = relPathOf(stream.node);
            stream.nfd = openSync(lowerHostPath(rel), fsConstants.O_RDONLY);
          }
          return NODEFS.stream_ops.mmap(stream, length, position, prot, flags);
        },

        msync(stream, buffer, offset, length, mmapFlags) {
          return OVERLAYFS.stream_ops.write(stream, buffer, 0, length, offset);
        },
      },
    };

    if (!FS.analyzePath(vfsMountPoint).exists) {
      FS.mkdirTree(vfsMountPoint);
    }
    FS.mount(OVERLAYFS, { lowerRoot, upperRoot }, vfsMountPoint);

    return () => {
      try {
        FS.unmount(vfsMountPoint);
      } catch {}
    };
  };
}
