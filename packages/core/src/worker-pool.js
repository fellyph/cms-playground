// Opt-in multi-worker PHP-WASM request pool using node:worker_threads.
// Keeps Slot 0 in-process (zero IPC for c=1) and distributes concurrent requests across worker threads.

import { cpus } from 'node:os';
import { Worker } from 'node:worker_threads';
import { EXIT_CODES, PlaygroundError } from './errors.js';

const MAX_WORKERS = 32;
const WORKER_SCRIPT_URL = new URL('./php-worker.js', import.meta.url);

/**
 * Resolves a `--workers` CLI/API option into a validated positive integer worker count.
 * Defaults to 1 to preserve instant boot and minimal memory footprint.
 */
export function resolveWorkerCount(value) {
  if (value === undefined || value === null || value === '') {
    return 1;
  }

  if (typeof value === 'string' && value.trim().toLowerCase() === 'auto') {
    const coreCount = cpus().length || 2;
    return Math.max(1, Math.min(6, coreCount - 1));
  }

  const parsed = typeof value === 'number' ? value : Number(String(value).trim());

  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_WORKERS) {
    throw new PlaygroundError(
      `Invalid --workers value "${value}". Expected an integer between 1 and ${MAX_WORKERS}, or "auto".`,
      {
        code: 'invalid_option',
        exitCode: EXIT_CODES.VALIDATION,
        suggestions: ['Pass --workers=4, --workers=auto, or omit --workers for the default single worker.'],
      }
    );
  }

  return parsed;
}

function spawnPhpWorker(workerData) {
  return new Promise((resolveWorker, rejectWorker) => {
    const worker = new Worker(WORKER_SCRIPT_URL, { workerData });
    let settled = false;

    const onMessage = (msg) => {
      if (msg?.type === 'ready') {
        settled = true;
        worker.off('message', onMessage);
        worker.off('error', onError);
        worker.off('exit', onExit);
        resolveWorker(worker);
      } else if (msg?.type === 'init_error') {
        settled = true;
        worker.off('message', onMessage);
        worker.off('error', onError);
        worker.off('exit', onExit);
        worker.terminate().catch(() => {});
        rejectWorker(new Error(msg.error || 'PHP worker failed to initialize'));
      }
    };

    const onError = (err) => {
      if (!settled) {
        settled = true;
        rejectWorker(err);
      }
    };

    const onExit = (code) => {
      if (!settled) {
        settled = true;
        rejectWorker(new Error(`PHP worker exited prematurely with code ${code}`));
      }
    };

    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);
  });
}

function resolveFileNotFoundAction(adapter, reqUrl, baseUrl) {
  if (typeof adapter?.getFileNotFoundAction !== 'function') {
    return { type: '404' };
  }
  try {
    const pathname = new URL(reqUrl, baseUrl).pathname;
    return adapter.getFileNotFoundAction(pathname) ?? { type: '404' };
  } catch {
    return adapter.getFileNotFoundAction(reqUrl) ?? { type: '404' };
  }
}

/**
 * Creates a request pool backed by `count` worker threads (keeping the main event loop non-blocking).
 */
export async function createWorkerPool({ count, primaryHandler, adapter, url, workerConfig, debugLog = () => {} }) {
  const workers = [];

  if (count > 1) {
    debugLog(`Spawning ${count} PHP-WASM worker threads...`);
    try {
      const spawned = await Promise.all(
        Array.from({ length: count }, () => spawnPhpWorker(workerConfig))
      );
      workers.push(...spawned);
    } catch (error) {
      await Promise.all(workers.map((w) => w.terminate().catch(() => {})));
      throw error;
    }
  }

  let closed = false;
  let nextReqId = 1;
  const waitQueue = [];
  const primaryWaitQueue = [];

  const primarySlot = {
    id: 0,
    busy: false,
    kind: 'primary',
    async execute(req) {
      const phpResponse = await primaryHandler.request({
        url: req.url,
        method: req.method,
        headers: req.headers,
        body: req.body && req.body.length ? new Uint8Array(req.body) : undefined,
      });
      return {
        status: phpResponse.httpStatusCode,
        headers: phpResponse.headers,
        body: phpResponse.bytes,
        isStatic: false,
      };
    },
  };

  const workerSlots = workers.map((worker, idx) => {
    const pending = new Map();

    worker.on('message', (msg) => {
      if (msg?.type !== 'response' || !pending.has(msg.id)) {
        return;
      }
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) {
        reject(new Error(msg.error));
      } else {
        resolve({
          status: msg.status,
          headers: msg.headers,
          body: msg.body instanceof Uint8Array ? msg.body : new Uint8Array(msg.body ?? []),
          isStatic: false,
        });
      }
    });

    worker.on('error', (err) => {
      for (const { reject } of pending.values()) {
        reject(err);
      }
      pending.clear();
    });

    worker.on('exit', (code) => {
      for (const { reject } of pending.values()) {
        reject(new Error(`PHP worker exited with code ${code}`));
      }
      pending.clear();
    });

    return {
      id: idx + 1,
      busy: false,
      kind: 'worker',
      worker,
      execute(req) {
        const id = nextReqId++;
        const fileNotFoundAction = resolveFileNotFoundAction(adapter, req.url, url);
        const bodyBytes = req.body && req.body.length ? new Uint8Array(req.body) : undefined;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          const message = {
            type: 'request',
            id,
            url: req.url,
            method: req.method,
            headers: req.headers,
            body: bodyBytes,
            fileNotFoundAction,
          };
          if (bodyBytes) {
            worker.postMessage(message, [bodyBytes.buffer]);
          } else {
            worker.postMessage(message);
          }
        });
      },
    };
  });

  // When worker threads are active, dispatch HTTP exclusively on worker threads so
  // synchronous PHP-WASM execution never blocks the main Node HTTP event loop.
  const slots = workerSlots.length > 0 ? workerSlots : [primarySlot];

  function drain(slot) {
    if (closed) {
      slot.busy = false;
      return;
    }

    // Prioritize exclusive primary tasks on Slot 0 if any are waiting.
    if (slot === primarySlot && primaryWaitQueue.length > 0) {
      const nextPrimary = primaryWaitQueue.shift();
      slot.busy = true;
      Promise.resolve()
        .then(nextPrimary.task)
        .then(nextPrimary.resolve, nextPrimary.reject)
        .finally(() => drain(slot));
      return;
    }

    if (waitQueue.length > 0) {
      const next = waitQueue.shift();
      slot.busy = true;
      slot
        .execute(next.req)
        .then(next.resolve, next.reject)
        .finally(() => drain(slot));
      return;
    }

    slot.busy = false;
  }

  function dispatchPhp(req) {
    if (closed) {
      return Promise.reject(new Error('Worker pool is closed'));
    }

    const idleSlot = slots.find((s) => !s.busy);
    if (idleSlot) {
      idleSlot.busy = true;
      return new Promise((resolve, reject) => {
        idleSlot
          .execute(req)
          .then(resolve, reject)
          .finally(() => drain(idleSlot));
      });
    }

    return new Promise((resolve, reject) => {
      waitQueue.push({ req, resolve, reject });
    });
  }

  function runOnPrimary(task) {
    if (closed) {
      return Promise.reject(new Error('Worker pool is closed'));
    }

    if (!primarySlot.busy) {
      primarySlot.busy = true;
      return new Promise((resolve, reject) => {
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => drain(primarySlot));
      });
    }

    return new Promise((resolve, reject) => {
      primaryWaitQueue.push({ task, resolve, reject });
    });
  }

  async function close() {
    if (closed) {
      return;
    }
    closed = true;

    const closeErr = new Error('Playground worker pool is shutting down');
    while (waitQueue.length > 0) {
      waitQueue.shift().reject(closeErr);
    }
    while (primaryWaitQueue.length > 0) {
      primaryWaitQueue.shift().reject(closeErr);
    }

    await Promise.all(
      workers.map(async (worker) => {
        try {
          worker.postMessage({ type: 'close' });
        } catch {}
        try {
          await worker.terminate();
        } catch {}
      })
    );
  }

  return {
    size: slots.length,
    dispatchPhp,
    runOnPrimary,
    close,
  };
}
