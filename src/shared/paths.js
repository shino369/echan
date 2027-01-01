// Where the app keeps its state, model folder, and control socket. Shared by the Electron main
// process and the CLI so both agree without asking each other.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const APP_NAME = 'echan';
const AUTH_TOKEN_RE = /^[0-9a-f]{64}$/;

/**
 * Resolved path with Windows case folded, for comparing paths from different sources. Uses the
 * platform's path rules (not the host's) so Windows comparisons also work in tests on POSIX.
 * @param {string} p @param {NodeJS.Platform} [platform]
 */
export function normPath(p, platform = process.platform) {
  const resolved = (platform === 'win32' ? path.win32 : path.posix).resolve(p);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * True when [a] and [b] point at the same path (case-insensitively on Windows).
 * @param {string} a @param {string} b @param {NodeJS.Platform} [platform]
 */
export const samePath = (a, b, platform) => normPath(a, platform) === normPath(b, platform);

/** Best-effort OS username when USERNAME is not in the environment. */
function osUsername() {
  /* c8 ignore next 5 -- fallback when USERNAME is absent */
  try {
    return os.userInfo().username;
  } catch {
    return undefined;
  }
}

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
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string, user?: string, token?: string | null }} [ctx]
 */
export const socketPath = (ctx = {}) => endpoint(ctx, 'control.sock', '');

/**
 * The daemon's endpoint (hooks and the CLI talk to it): `daemon.sock`, or the pipe name plus `-d`.
 * @param {Parameters<typeof socketPath>[0]} [ctx]
 */
export const daemonSocketPath = (ctx = {}) => endpoint(ctx, 'daemon.sock', '-d');

/**
 * The companion bridge's user-only IPC endpoint: `companion.sock`, or the pipe name plus `-c`.
 * @param {Parameters<typeof socketPath>[0]} [ctx]
 */
export const companionSocketPath = (ctx = {}) => endpoint(ctx, 'companion.sock', '-c');

/** @param {NonNullable<Parameters<typeof socketPath>[0]>} ctx @param {string} file @param {string} pipeSuffix */
function endpoint(ctx, file, pipeSuffix) {
  const platform = ctx.platform ?? process.platform;
  if (platform === 'win32') {
    const env = ctx.env ?? process.env;
    const rawUser =
      ctx.user ??
      env.USERNAME ??
      (!ctx.env || ctx.env === process.env ? osUsername() : undefined) ??
      'user';
    const user = rawUser.replace(/[^A-Za-z0-9_.-]/g, '_');
    const homeSuffix = env.ECHAN_HOME ? '-' + hash(path.resolve(env.ECHAN_HOME)) : '';
    const tokenSuffix =
      typeof ctx.token === 'string' && AUTH_TOKEN_RE.test(ctx.token)
        ? '-' + ctx.token.slice(0, 12)
        : '';
    return `\\\\.\\pipe\\echan-${user}${homeSuffix}${tokenSuffix}${pipeSuffix}`;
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
export const authTokenPath = (ctx) => path.join(dataDir(ctx), 'auth.token');

/**
 * Reads the per-user 256-bit auth token from `dir/auth.token`, or null if missing/invalid.
 * @param {string} dir
 * @returns {string | null}
 */
export function readAuthToken(dir) {
  try {
    const text = readFileSync(path.join(dir, 'auth.token'), 'utf8').trim();
    return AUTH_TOKEN_RE.test(text) ? text : null;
  } catch {
    return null;
  }
}

/**
 * Reads or atomically creates `dir/auth.token` (0700 folder, 0600 file).
 * Writes the full token to a private temp file first and publishes via `linkSync` so concurrent
 * processes never observe a 0-byte file or overwrite a winning token.
 * @param {string} dir
 * @returns {string}
 */
export function ensureAuthToken(dir) {
  const existing = readAuthToken(dir);
  if (existing) return existing;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'auth.token');
  const tmp = path.join(dir, `.auth.token.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const token = randomBytes(32).toString('hex');
  writeFileSync(tmp, token, { flag: 'wx', mode: 0o600 });
  try {
    linkSync(tmp, file);
    return token;
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code === 'EEXIST') {
      const raced = readAuthToken(dir);
      if (raced) return raced;
      renameSync(tmp, file);
      return readAuthToken(dir) ?? token;
    }
    /* c8 ignore next 5 -- filesystems without hard-link support */
    if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EXDEV') {
      renameSync(tmp, file);
      return readAuthToken(dir) ?? token;
    }
    throw error;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Constant-time check for an `Authorization: Bearer <token>` header.
 * @param {string | undefined} header @param {string} token
 */
export function validAuthToken(header, token) {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The built-in E-chan model folder (installed by `echan fetch`). @param {Parameters<typeof dataDir>[0]} [ctx] */
export const modelDir = (ctx) => path.join(dataDir(ctx), 'model');
/** Imported avatars and voices live under this folder (`avatars/<name>/`, `voices/<name>.voice.gguf`). @param {Parameters<typeof dataDir>[0]} [ctx] */
export const modelsDir = (ctx) => path.join(dataDir(ctx), 'models');
/** Imported avatar model folders (`<name>/`). @param {Parameters<typeof dataDir>[0]} [ctx] */
export const avatarsDir = (ctx) => path.join(modelsDir(ctx), 'avatars');
/** Imported voice files (`<name>.voice.gguf`). @param {Parameters<typeof dataDir>[0]} [ctx] */
export const userVoicesDir = (ctx) => path.join(modelsDir(ctx), 'voices');
/** @param {Parameters<typeof dataDir>[0]} [ctx] */
export const statePath = (ctx) => path.join(dataDir(ctx), 'state.json');
/** @param {Parameters<typeof dataDir>[0]} [ctx] */
export const userMotionsPath = (ctx) => path.join(dataDir(ctx), 'motions.user.json');
/** The single user config file (`avatar`, `voice`, `bubble`, `progress`, and `tts`). @param {Parameters<typeof dataDir>[0]} [ctx] */
export const settingsPath = (ctx) => path.join(dataDir(ctx), 'config.json');
/** Companion routing policy file (absent until Companion is enabled). @param {Parameters<typeof dataDir>[0]} [ctx] */
export const companionPath = (ctx) => path.join(dataDir(ctx), 'companion.json');

/**
 * A live bridge keeps its startup credential. Replacing it would point a
 * subsequent Windows shutdown request at a different pipe.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function ensureCompanionAuthToken(env = process.env) {
  const dir = dataDir({ env });
  const token = readAuthToken(dir);
  if (token) return token;
  if (
    lstatSync(authTokenPath({ env }), { throwIfNoEntry: false }) ||
    lstatSync(companionPath({ env }), { throwIfNoEntry: false })
  )
    throw new Error(
      'Cannot verify Companion credentials. Check the existing profile before starting.'
    );
  return ensureAuthToken(dir);
}
/** Companion paired devices registry (hashed tokens only, absent until paired). @param {Parameters<typeof dataDir>[0]} [ctx] */
export const companionDevicesPath = (ctx) => path.join(dataDir(ctx), 'companion-devices.json');
/** Where the clone lives, for hooks copied out of it (kyoten plugin). @param {Parameters<typeof dataDir>[0]} [ctx] */
export const installPath = (ctx) => path.join(dataDir(ctx), 'install.json');
/** @param {Parameters<typeof dataDir>[0]} [ctx] */
export const daemonLogPath = (ctx) => path.join(dataDir(ctx), 'daemon.log');
