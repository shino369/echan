// Single user config at <dataDir>/config.json:
// - Four independent top-level boolean flags: avatar, voice, bubble, progress
// - Nested `tts` object for TTS engine, model, speaker voice, style, and progress tuning
import { closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { isObject } from './motions.js';
import { loadJson, saveJson } from './store.js';

export const FLAGS = /** @type {const} */ (['avatar', 'voice', 'bubble', 'progress']);

export const FLAG_DEFAULTS = Object.freeze({
  avatar: false,
  voice: false,
  bubble: true,
  progress: false,
});

/** @typedef {(typeof FLAGS)[number]} FlagName */
/** @typedef {{ avatar: boolean, voice: boolean, bubble: boolean, progress: boolean }} Flags */
/** @typedef {{ lockTimeoutMs?: number, staleMs?: number }} LockOptions */

const DEFAULT_LOCK_TIMEOUT_MS = 2000;
const DEFAULT_STALE_MS = 5000;
const WAIT_VIEW = new Int32Array(new SharedArrayBuffer(4));

/** @param {number} ms */
function sleepSync(ms) {
  Atomics.wait(WAIT_VIEW, 0, 0, ms);
}

/**
 * Attempts single-winner removal of a stale lock file: acquires a short-lived exclusive `.reap`
 * lock, re-checks that `lockPath` is still a regular file older than `staleMs`, and only then
 * unlinks it so a slow waiter can never delete a freshly acquired lock.
 *
 * @param {string} lockPath
 * @param {number} staleMs
 * @returns {boolean} true if a stale lock was removed
 */
function reapStaleLock(lockPath, staleMs) {
  const reapPath = `${lockPath}.reap`;
  /** @type {number} */
  let reapFd;
  try {
    reapFd = openSync(reapPath, 'wx', 0o600);
  } catch {
    try {
      if (Date.now() - statSync(reapPath).mtimeMs >= staleMs) {
        rmSync(reapPath, { force: true });
      }
    } catch {
      /* c8 ignore next 2 -- transient reap lock race */
    }
    return false;
  }
  try {
    const st = statSync(lockPath);
    if (!st.isFile() || Date.now() - st.mtimeMs < staleMs) return false;
    rmSync(lockPath, { force: true });
    return true;
  } catch {
    /* c8 ignore next 2 -- race: lock disappeared or became unremovable during reap */
    return false;
  } finally {
    try {
      closeSync(reapFd);
    } finally {
      rmSync(reapPath, { force: true });
    }
  }
}

/**
 * Serializes concurrent read-modify-write updates to `<dataDir>/config.json` across the Electron
 * app, CLI commands, and voice CLI via an exclusive lock file with stale-lock recovery.
 *
 * @template T
 * @param {string} file
 * @param {() => T} fn
 * @param {LockOptions} [options]
 * @returns {T}
 */
export function withConfigLock(file, fn, options = {}) {
  const timeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const lockPath = `${file}.lock`;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  /** @type {number | null} */
  let fd = null;

  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx', 0o600);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error;
      let removed = false;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs >= staleMs) {
          removed = reapStaleLock(lockPath, staleMs);
        }
      } catch (statError) {
        /* c8 ignore next 3 -- race: lock released between openSync and statSync */
        if (/** @type {NodeJS.ErrnoException} */ (statError).code === 'ENOENT') {
          continue;
        }
      }
      if (removed) continue;
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for config lock: ${lockPath}`, { cause: error });
      }
      sleepSync(15);
    }
  }

  try {
    return fn();
  } finally {
    try {
      closeSync(fd);
    } finally {
      rmSync(lockPath, { force: true });
    }
  }
}

/**
 * The raw config object, or {} when missing, unreadable, or not a plain object.
 * @param {string} file
 * @returns {Record<string, any>}
 */
export function loadRawConfig(file) {
  const data = loadJson(file, {});
  return isObject(data) ? data : {};
}

/**
 * Reads the four top-level boolean feature flags with safe defaults.
 * @param {string} file
 * @returns {Flags}
 */
export function loadFlags(file) {
  const raw = loadRawConfig(file);
  return {
    avatar: typeof raw.avatar === 'boolean' ? raw.avatar : FLAG_DEFAULTS.avatar,
    voice: typeof raw.voice === 'boolean' ? raw.voice : FLAG_DEFAULTS.voice,
    bubble: typeof raw.bubble === 'boolean' ? raw.bubble : FLAG_DEFAULTS.bubble,
    progress: typeof raw.progress === 'boolean' ? raw.progress : FLAG_DEFAULTS.progress,
  };
}

/**
 * Atomically updates `<dataDir>/config.json` under the config lock.
 * @param {string} file
 * @param {(current: Record<string, any>) => Record<string, any>} updater
 * @param {LockOptions} [options]
 * @returns {Record<string, any>}
 */
export function updateConfig(file, updater, options) {
  return withConfigLock(
    file,
    () => {
      const current = loadRawConfig(file);
      const next = updater({ ...current });
      saveJson(file, next);
      return next;
    },
    options
  );
}

/**
 * Sets one top-level boolean flag and preserves every other key (including `tts`).
 * @param {string} file
 * @param {FlagName} name
 * @param {boolean} on
 * @param {LockOptions} [options]
 * @returns {Flags}
 */
export function setFlag(file, name, on, options) {
  if (!FLAGS.includes(name)) throw new Error(`unknown flag "${name}"`);
  if (typeof on !== 'boolean') throw new Error(`flag "${name}" must be a boolean`);
  updateConfig(file, (cur) => ({ ...cur, [name]: on }), options);
  return loadFlags(file);
}

/**
 * Atomically updates `config.tts` without modifying top-level feature flags.
 * @param {string} file
 * @param {(currentTts: Record<string, any>) => Record<string, any>} updater
 * @param {LockOptions} [options]
 * @returns {Record<string, any>}
 */
export function updateTtsConfig(file, updater, options) {
  const next = updateConfig(
    file,
    (cur) => {
      const prevTts = isObject(cur.tts) ? cur.tts : {};
      const nextTts = updater({ ...prevTts });
      return { ...cur, tts: nextTts };
    },
    options
  );
  return next.tts;
}

/**
 * Splits a legacy kyoten-voice / `src/voice/config.json` object into the unified schema:
 * hoists `progress` (boolean or `progress.enabled`) to top-level `progress` and keeps remaining
 * synthesis settings under `tts` (with `progress` tuning keys minus `enabled`).
 *
 * @param {unknown} legacy
 * @returns {{ tts: Record<string, any>, progress: boolean | undefined }}
 */
export function extractLegacyVoiceConfig(legacy) {
  if (!isObject(legacy)) return { tts: {}, progress: undefined };
  /** @type {Record<string, any>} */
  const tts = {};
  /** @type {boolean | undefined} */
  let progress;

  for (const [key, value] of Object.entries(legacy)) {
    if (key === 'progress') {
      if (typeof value === 'boolean') {
        progress = value;
      } else if (isObject(value)) {
        if (typeof value.enabled === 'boolean') progress = value.enabled;
        const rest = Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'enabled'));
        if (Object.keys(rest).length > 0) tts.progress = rest;
      }
      continue;
    }
    tts[key] = value;
  }
  return { tts, progress };
}

/**
 * One-shot migration from legacy `<clone>/src/voice/config.json` and `<dataDir>/state.json`
 * (`avatar.ui.bubble`) into the single `<dataDir>/config.json`. Renames the legacy voice config
 * to `*.migrated` once imported so only one `config.json` remains.
 *
 * @param {string} file
 * @param {{ legacyVoiceFile?: string, stateFile?: string }} [sources]
 * @returns {{ migratedVoice: boolean, migratedBubble: boolean }}
 */
export function migrateLegacyConfig(file, { legacyVoiceFile, stateFile } = {}) {
  const hasLegacyVoice = Boolean(legacyVoiceFile && existsSync(legacyVoiceFile));
  const hasState = Boolean(stateFile && existsSync(stateFile));
  if (!hasLegacyVoice && !hasState) {
    return { migratedVoice: false, migratedBubble: false };
  }

  return withConfigLock(file, () => {
    const cur = loadRawConfig(file);
    /** @type {Record<string, any>} */
    const next = { ...cur };
    let migratedVoice = false;
    let migratedBubble = false;

    if (legacyVoiceFile && existsSync(legacyVoiceFile) && !isObject(cur.tts)) {
      const legacy = loadJson(legacyVoiceFile, null);
      if (isObject(legacy)) {
        const { tts, progress } = extractLegacyVoiceConfig(legacy);
        next.tts = tts;
        if (typeof next.progress !== 'boolean' && typeof progress === 'boolean') {
          next.progress = progress;
        }
        migratedVoice = true;
      }
    }

    if (stateFile && existsSync(stateFile) && typeof next.bubble !== 'boolean') {
      const st = loadJson(stateFile, null);
      if (isObject(st) && isObject(st.avatar) && isObject(st.avatar.ui)) {
        if (typeof st.avatar.ui.bubble === 'boolean') {
          next.bubble = st.avatar.ui.bubble;
          migratedBubble = true;
        }
      }
    }

    if (migratedVoice || migratedBubble) {
      saveJson(file, next);
    }
    if (migratedVoice && legacyVoiceFile && existsSync(legacyVoiceFile)) {
      renameSync(legacyVoiceFile, `${legacyVoiceFile}.migrated`);
    }
    return { migratedVoice, migratedBubble };
  });
}
