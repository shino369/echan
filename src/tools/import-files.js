// Publishes an imported model folder without touching unrelated files already in it: generated
// files are staged in a private sibling folder (owner-only modes, like the app's data folder),
// then moved into place one by one with backups so a failure leaves the previous files restored.
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * @param {string} outDir
 * @param {[string, string | Buffer][]} files
 * @param {{ renameSync?: typeof renameSync }} [ops]
 */
export function publishModelDir(outDir, files, ops = {}) {
  const rename = ops.renameSync ?? renameSync;
  const resolved = path.resolve(outDir);
  const parent = path.dirname(resolved);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(path.join(parent, '.echan-import-'));
  try {
    for (const [name, data] of files) {
      writeFileSync(path.join(stage, name), data, { mode: 0o600 });
    }
    if (!existsSync(resolved)) {
      rename(stage, resolved);
      return;
    }
    // Existing folder: replace only the generated files, keeping everything else in place.
    const backup = mkdtempSync(path.join(parent, '.echan-import-'));
    /** @type {{ target: string, saved: string | null }[]} */
    const done = [];
    let keepBackup = false;
    try {
      for (const [name] of files) {
        const target = path.join(resolved, name);
        /** @type {string | null} */
        let saved = null;
        try {
          if (existsSync(target)) {
            const dest = path.join(backup, name);
            rename(target, dest);
            saved = dest;
          }
          rename(path.join(stage, name), target);
        } catch (error) {
          // The current file may already have been moved aside; try to put it back too.
          if (saved) {
            try {
              rename(saved, target);
            } catch {
              keepBackup = true;
            }
          }
          throw error;
        }
        done.push({ target, saved });
      }
    } catch (error) {
      for (const { target, saved } of done.reverse()) {
        try {
          rmSync(target, { force: true });
          if (saved) rename(saved, target);
        } catch {
          keepBackup = true;
        }
      }
      throw error;
    } finally {
      if (!keepBackup) rmSync(backup, { recursive: true, force: true });
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
