import { closeSync, mkdirSync, openSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Holds an exclusive file across asynchronous work. A lock left behind by a crash expires.
 * @template T
 * @param {string} lock
 * @param {() => Promise<T>} fn
 * @param {{ pollMs?: number, staleMs?: number }} [options]
 * @returns {Promise<T>}
 */
export async function withFileLock(lock, fn, { pollMs = 200, staleMs = 5 * 60_000 } = {}) {
  mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx', 0o600));
      break;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error;
      const stat = statSync(lock, { throwIfNoEntry: false });
      if (!stat) continue;
      if (Date.now() - stat.mtimeMs > staleMs) rmSync(lock, { force: true });
      else await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { force: true });
  }
}
