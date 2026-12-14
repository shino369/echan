// Where the app keeps its state, model folder, and control socket. Shared by the Electron main
// process and the CLI so both agree without asking each other.
import os from 'node:os';
import path from 'node:path';

export const APP_NAME = 'echan';

/**
 * The per-user data folder: Electron's userData for this app name, or ECHAN_HOME when set.
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string }} [ctx]
 */
export function dataDir({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
} = {}) {
  if (env.ECHAN_HOME) return path.resolve(env.ECHAN_HOME);
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', APP_NAME);
  if (platform === 'win32') {
    return path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), APP_NAME);
  }
  return path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), APP_NAME);
}

/**
 * The control endpoint: a Unix socket in the data folder, or a per-user named pipe on Windows.
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string, user?: string }} [ctx]
 */
export const socketPath = (ctx = {}) => endpoint(ctx, 'control.sock', '');

/**
 * The daemon's endpoint (hooks and the CLI talk to it): `daemon.sock`, or the pipe name plus `-d`.
 * @param {Parameters<typeof socketPath>[0]} [ctx]
 */
export const daemonSocketPath = (ctx = {}) => endpoint(ctx, 'daemon.sock', '-d');

/** @param {NonNullable<Parameters<typeof socketPath>[0]>} ctx @param {string} file @param {string} pipeSuffix */
function endpoint(ctx, file, pipeSuffix) {
  const platform = ctx.platform ?? process.platform;
  if (platform === 'win32') {
    const env = ctx.env ?? process.env;
    const user = (ctx.user ?? env.USERNAME ?? 'user').replace(/[^A-Za-z0-9_.-]/g, '_');
    const suffix = env.ECHAN_HOME ? '-' + hash(path.resolve(env.ECHAN_HOME)) : '';
    return `\\\\.\\pipe\\echan-${user}${suffix}${pipeSuffix}`;
  }
  return path.join(dataDir(ctx), file);
}

/** @param {string} s A short stable hash so each ECHAN_HOME gets its own pipe. */
function hash(s) {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return h.toString(16);
}

/** @param {Parameters<typeof dataDir>[0]} [ctx] */
export const modelDir = (ctx) => path.join(dataDir(ctx), 'model');
/** @param {Parameters<typeof dataDir>[0]} [ctx] */
export const statePath = (ctx) => path.join(dataDir(ctx), 'state.json');
/** @param {Parameters<typeof dataDir>[0]} [ctx] */
export const userMotionsPath = (ctx) => path.join(dataDir(ctx), 'motions.user.json');
/** The switches and avatar settings (`voice`, `avatar`). @param {Parameters<typeof dataDir>[0]} [ctx] */
export const settingsPath = (ctx) => path.join(dataDir(ctx), 'config.json');
/** Where the clone lives, for hooks copied out of it (kyoten plugin). @param {Parameters<typeof dataDir>[0]} [ctx] */
export const installPath = (ctx) => path.join(dataDir(ctx), 'install.json');
/** @param {Parameters<typeof dataDir>[0]} [ctx] */
export const daemonLogPath = (ctx) => path.join(dataDir(ctx), 'daemon.log');
