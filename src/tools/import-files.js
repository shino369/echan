// Publishes an imported model folder without touching unrelated files already in it: generated
// files are staged in a private sibling folder (owner-only modes, like the app's data folder),
// then moved into place one by one with backups so a failure leaves the previous files restored.
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * @param {string} outDir
 * @param {[string, string | Buffer][]} files
 */
export function publishModelDir(outDir, files) {
  const resolved = path.resolve(outDir);
  const parent = path.dirname(resolved);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(path.join(parent, '.echan-import-'));
  try {
    for (const [name, data] of files) {
      writeFileSync(path.join(stage, name), data, { mode: 0o600 });
    }
    if (!existsSync(resolved)) {
      renameSync(stage, resolved);
      return;
    }
    // Existing folder: replace only the generated files, keeping everything else in place.
    const backup = mkdtempSync(path.join(parent, '.echan-import-'));
    /** @type {{ target: string, backup: string | null }[]} */
    const done = [];
    try {
      for (const [name] of files) {
        const target = path.join(resolved, name);
        /** @type {string | null} */
        let saved = null;
        if (existsSync(target)) {
          saved = path.join(backup, name);
          renameSync(target, saved);
        }
        try {
          renameSync(path.join(stage, name), target);
        } catch (error) {
          if (saved) renameSync(saved, target);
          throw error;
        }
        done.push({ target, backup: saved });
      }
    } catch (error) {
      for (const { target, backup: saved } of done.reverse()) {
        rmSync(target, { force: true });
        if (saved) renameSync(saved, target);
      }
      throw error;
    } finally {
      rmSync(backup, { recursive: true, force: true });
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
