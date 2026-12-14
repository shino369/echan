// Starts the speech engine the way `echan voice on` does (src/voice/voice.js on: engine, voice
// file, pid record, and the local tagger when configured), for the daemon when voice is on but
// the engine is down.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const VOICE_CLI = fileURLToPath(new URL('../voice/voice.js', import.meta.url));

/**
 * Resolves true when `voice.js on` exits cleanly (the caller still checks the port).
 * @param {typeof spawn} [run]
 * @returns {Promise<boolean>}
 */
export function startEngineCli(run = spawn) {
  return new Promise((resolve) => {
    const child = run(process.execPath, [VOICE_CLI, 'on'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
}
