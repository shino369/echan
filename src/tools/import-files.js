// Publishes an imported model folder without touching unrelated files already in it: generated
// files are staged in a private sibling folder (owner-only modes, like the app's data folder),
// then moved into place one by one with backups so a failure leaves the previous files restored.
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { withFileLock } from '../shared/file-lock.js';

/** Keep the exact library name used for selection on case-insensitive volumes.
 * @param {string} dir */
export function assertModelSpelling(dir) {
  if (!existsSync(dir)) return;
  const base = path.basename(dir);
  const names = readdirSync(path.dirname(dir));
  if (names.includes(base)) return;
  const match = names.find(
    (name) => name.normalize().toLowerCase() === base.normalize().toLowerCase()
  );
  throw new Error(
    `model name "${base}" aliases an existing folder\nFix: select ${match ? `"${match}"` : 'its on-disk name'} or move the existing folder before installing "${base}"`
  );
}

/**
 * @param {string} outDir
 * @param {[string, string | Buffer][]} files
 * @param {{ renameSync?: typeof renameSync, rmSync?: typeof rmSync, force?: boolean, activate?: () => Promise<void> }} [ops]
 */
export function publishModelDir(outDir, files, ops = {}) {
  const resolved = path.resolve(outDir);
  const parent = path.dirname(resolved);
  return withFileLock(path.join(parent, '.echan-import.lock'), async () => {
    if (ops.activate) assertModelSpelling(resolved);
    if (ops.force === false && existsSync(path.join(resolved, 'rig.p2lrt'))) {
      throw new Error(`${outDir} already holds a model; pass --force to replace it`);
    }
    await publish(resolved, files, ops);
  });
}

/** @param {string} resolved @param {[string, string | Buffer][]} files @param {NonNullable<Parameters<typeof publishModelDir>[2]>} ops */
async function publish(resolved, files, ops) {
  const rename = ops.renameSync ?? renameSync;
  const remove = ops.rmSync ?? rmSync;
  const parent = path.dirname(resolved);
  const stage = mkdtempSync(path.join(parent, '.echan-import-'));
  try {
    for (const [name, data] of files) {
      writeFileSync(path.join(stage, name), data, { mode: 0o600 });
    }
    if (!existsSync(resolved)) {
      rename(stage, resolved);
      try {
        await ops.activate?.();
      } catch (error) {
        for (const [name] of files) {
          try {
            remove(path.join(resolved, name), { force: true });
          } catch {
            // Keep removing the rest; the activation error matters more.
          }
        }
        // Leave files another process may have added while activation was pending.
        try {
          if (readdirSync(resolved).length === 0) rmdirSync(resolved);
        } catch {
          // The folder stays while another process uses it.
        }
        throw error;
      }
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
      await ops.activate?.();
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
