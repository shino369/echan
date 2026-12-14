// Shared test helpers.
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** A new empty directory under the OS temp dir, with symlinks resolved (macOS /var). */
export const fresh = (prefix = 'echan-test-') =>
  realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));

/**
 * Collects the lines a CLI prints; extra joins the deps passed to main.
 * @param {Record<string, unknown>} [extra]
 */
export function captureIo(extra = {}) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const deps = /** @type {any} */ ({
    out: (/** @type {string} */ s) => out.push(s),
    err: (/** @type {string} */ s) => err.push(s),
    ...extra,
  });
  return { out, err, deps };
}
