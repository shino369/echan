// Menu actions for the user's imported-assets folder.
import { mkdir } from 'node:fs/promises';
import { modelsDir } from '../shared/paths.js';

/**
 * Opens <dataDir>/models (holding `avatars/<name>/` model folders and `voices/<name>.voice.gguf`
 * files), creating it on first use so files can be dropped or deleted there. Rejects when the
 * folder cannot be created or the OS file manager reports an error string.
 * @param {{ openPath: (dir: string) => Promise<string> }} shell
 * @param {Parameters<typeof modelsDir>[0]} [ctx]
 */
export async function openModelsFolder(shell, ctx = {}) {
  const dir = modelsDir(ctx);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const error = await shell.openPath(dir);
  if (error) throw new Error(`could not open ${dir}: ${error}`);
}
