// The daemon's view of the desktop app: is it up, send it a command, and start it when the avatar
// switch is on but nobody answers (at most once a minute, so a broken install does not loop).
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { request as clientRequest } from '../shared/client.js';

export const START_RETRY_MS = 60_000;
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/**
 * Starts the desktop app from this clone (the electron binary in node_modules), detached, so it
 * outlives whoever started it.
 * @param {typeof spawn} [run]
 * @param {() => string} [resolveElectron]
 */
export function startApp(
  run = spawn,
  resolveElectron = () => /** @type {string} */ (createRequire(import.meta.url)('electron'))
) {
  const electron = resolveElectron();
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // Tells the app it was started by the CLI/daemon, so it honors the avatar switch once its
  // control socket is bound (an `echan off` may have run while Electron was still starting).
  env.ECHAN_LAUNCHED = '1';
  const child = run(electron, [ROOT], {
    cwd: ROOT,
    env,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', () => {});
  child.unref();
}

/**
 * @param {{
 *   socketPath: string, startApp: () => void, log: (line: string) => void,
 *   request?: typeof clientRequest, now?: () => number, token?: string | null,
 * }} deps
 */
export function appClient({
  socketPath,
  startApp,
  log,
  request = clientRequest,
  now = Date.now,
  token,
}) {
  let lastStart = -Infinity;

  async function alive() {
    try {
      return (
        (await request({ socketPath, path: '/v1/health', timeoutMs: 500, token })).status === 200
      );
    } catch {
      return false;
    }
  }

  return {
    alive,
    /** @param {Record<string, unknown>} command @returns {Promise<boolean>} true when the app took it */
    async send(command) {
      try {
        const res = await request({
          socketPath,
          method: 'POST',
          path: '/v1/command',
          json: command,
          timeoutMs: 1000,
          token,
        });
        if (res.status !== 200) log(`app refused ${JSON.stringify(command)}: ${res.json?.error}`);
        return res.status === 200;
      } catch {
        return false;
      }
    },
    /** True when the app answers; otherwise starts it (rate-limited) and gives false for now. */
    async ensure() {
      if (await alive()) return true;
      if (now() - lastStart >= START_RETRY_MS) {
        lastStart = now();
        log('starting the app');
        try {
          startApp();
        } catch (error) {
          log(`app start: ${/** @type {Error} */ (error).message}`);
        }
      }
      return false;
    },
  };
}
