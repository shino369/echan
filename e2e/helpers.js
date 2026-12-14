import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { _electron as electron } from '@playwright/test';
import { modelDir } from '../src/shared/paths.js';

/** The imported model the e2e suite runs against (the user's rig is not in the repository). */
export const MODEL = process.env.ECHAN_E2E_MODEL || modelDir({ env: {} });

/** Launches the app in a fresh data folder and waits until the avatar loaded. */
export async function launch(extraEnv = {}) {
  if (!existsSync(path.join(MODEL, 'rig.p2lrt'))) {
    throw new Error(
      `No model at ${MODEL}. Fix: node cli/echan.js import <Echan.html> --model3 <layout.model3.json>`
    );
  }
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-e2e-')));
  const app = await electron.launch({
    args: ['.'],
    env: { ...process.env, ECHAN_E2E: '1', ECHAN_HOME: home, ECHAN_MODEL: MODEL, ...extraEnv },
  });
  const page = await app.firstWindow();
  await page.waitForFunction(() => {
    const w = /** @type {any} */ (window);
    return w.__echan || w.__echanError;
  });
  const error = await page.evaluate(() => /** @type {any} */ (window).__echanError);
  if (error) throw new Error(`Avatar failed to load: ${error}`);
  return { app, page, home };
}
