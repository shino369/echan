// Shared test helpers.
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** A new empty directory under the OS temp dir, with symlinks resolved (macOS /var). */
export const fresh = (prefix = 'echan-test-') =>
  realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
