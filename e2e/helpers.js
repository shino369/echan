import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { _electron as electron } from '@playwright/test';
import { daemonSocketPath, modelDir, readAuthToken, socketPath } from '../src/shared/paths.js';

import { VOICE_PRESETS } from '../src/voice/config.js';

// ECHAN_HOME isolates preferences, but the engine lock and playback
// generation live under ECHAN_VOICE_DIR. Keep menu commands off the real state.
export function menuVoiceEnv(home = realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-menu-')))) {
  const dir = path.join(home, 'voice');
  mkdirSync(path.join(dir, 'voices'), { recursive: true });
  for (const preset of Object.values(VOICE_PRESETS)) {
    for (const file of [preset.drama, preset.irodori]) {
      copyFileSync(path.resolve('src/voice', file), path.join(dir, file));
    }
  }
  return { ECHAN_HOME: home, ECHAN_VOICE_DIR: dir };
}

/** The imported model the e2e suite runs against (the user's rig is not in the repository). */
export const MODEL =
  process.env.ECHAN_E2E_MODEL || modelDir({ env: { ...process.env, ECHAN_HOME: undefined } });

/**
 * Launches the app in a fresh data folder and waits until the avatar loaded.
 * @param {Record<string, string>} [extraEnv]
 * @param {string[]} [args] extra Electron command-line switches
 */
export async function launch(extraEnv = {}, args = []) {
  if (!existsSync(path.join(MODEL, 'rig.p2lrt'))) {
    throw new Error(
      `No model at ${MODEL}. Fix: node cli/echan.js import <Echan.html> --model3 <layout.model3.json>`
    );
  }
  const home = extraEnv.ECHAN_HOME
    ? realpathSync(extraEnv.ECHAN_HOME)
    : realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-e2e-')));
  const env = { ...process.env, ECHAN_E2E: '1', ECHAN_HOME: home, ECHAN_MODEL: MODEL, ...extraEnv };
  const app = await electron.launch({ args: ['.', ...args], env });
  const page = await app.firstWindow();
  await page.waitForFunction(() => {
    const w = /** @type {any} */ (window);
    return w.__echan || w.__echanError;
  });
  const error = await page.evaluate(() => /** @type {any} */ (window).__echanError);
  if (error) throw new Error(`Avatar failed to load: ${error}`);
  let token = readAuthToken(home);
  const deadline = Date.now() + 5000;
  while (!token && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    token = readAuthToken(home);
  }
  const ctx = { env: { ...process.env, ECHAN_HOME: home }, token };
  return {
    app,
    page,
    home,
    token,
    sock: socketPath(ctx),
    daemonSock: daemonSocketPath(ctx),
  };
}
