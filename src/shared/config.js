// Single user config at <dataDir>/config.json:
// - Five independent top-level boolean flags: avatar, voice, bubble, progress, control
// - Nested `tts` object for TTS engine, model, speaker voice, style, and progress tuning
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { stopDaemon } from './client.js';
import { isObject } from './motions.js';
import { loadJson, saveJson } from './store.js';

export const FLAGS = /** @type {const} */ (['avatar', 'voice', 'bubble', 'progress', 'control']);

export const FLAG_DEFAULTS = Object.freeze({
  avatar: false,
  voice: false,
  bubble: true,
  progress: false,
  control: false,
});

/** @typedef {(typeof FLAGS)[number]} FlagName */
/** @typedef {{ avatar: boolean, voice: boolean, bubble: boolean, progress: boolean, control: boolean }} Flags */
/** @typedef {{ lockTimeoutMs?: number, staleMs?: number }} LockOptions */
/** @typedef {'acquired' | 'retry' | 'wait'} LockOutcome */

const DEFAULT_LOCK_TIMEOUT_MS = 2000;
const DEFAULT_STALE_MS = 5000;
const LOCK_POLL_MS = 15;
const WAIT_VIEW = new Int32Array(new SharedArrayBuffer(4));

/** @param {number} ms */
function sleepSync(ms) {
  Atomics.wait(WAIT_VIEW, 0, 0, ms);
}

/** @returns {string} */
function newLockToken() {
  return `${process.pid}-${randomUUID()}`;
}

/**
 * Atomically creates `filePath` and writes its owner token. Returns false when it already exists.
 *
 * @param {string} filePath
 * @param {string} token
 * @returns {boolean}
 */
function createLockFile(filePath, token) {
  /** @type {number} */
  let fd;
  try {
    fd = openSync(filePath, 'wx', 0o600);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EEXIST') return false;
    /* c8 ignore next -- non-EEXIST open errors propagate to the caller */
    throw error;
  }
  try {
    writeSync(fd, token);
    return true;
  } finally {
    closeSync(fd);
  }
}

/**
 * @param {string} filePath
 * @returns {string | null}
 */
function readLockOwner(filePath) {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    /* c8 ignore next 2 -- race: lock removed between listing and reading */
    return null;
  }
}

/**
 * Runs `fn` while holding the short-lived `<lockPath>.reap` mutex that serializes every create,
 * inspect, and unlink of `lockPath`, so a stale-lock reaper can never interleave with a fresh
 * acquisition or release. Returns `null` if the mutex is still held at `deadline`.
 *
 * @template T
 * @param {string} lockPath
 * @param {number} staleMs
 * @param {number} deadline
 * @param {() => T} fn
 * @returns {T | null}
 */
function withReapMutex(lockPath, staleMs, deadline, fn) {
  const reapPath = `${lockPath}.reap`;
  const reapToken = newLockToken();
  while (!createLockFile(reapPath, reapToken)) {
    let retry = false;
    try {
      const st = statSync(reapPath);
      if (st.isFile() && Date.now() - st.mtimeMs >= staleMs) {
        rmSync(reapPath, { force: true });
        retry = true;
      }
    } catch (error) {
      /* c8 ignore next 3 -- race: reap lock removed between create and stat */
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') retry = true;
    }
    if (retry) continue;
    if (Date.now() >= deadline) return null;
    sleepSync(LOCK_POLL_MS);
  }
  try {
    return fn();
  } finally {
    /* c8 ignore next 5 -- race: reap lock replaced or unremovable while held */
    try {
      if (readLockOwner(reapPath) === reapToken) {
        rmSync(reapPath, { force: true });
      }
    } catch {
      /* uncovered: next waiter clears a stale reap lock */
    }
  }
}

/**
 * Serializes concurrent read-modify-write updates to `<dataDir>/config.json` across the Electron
 * app, CLI commands, and voice CLI via an exclusive owner-token lock file with stale-lock
 * recovery. Every create, stale check/unlink, and release happens under the `.reap` mutex so a
 * reaper can never unlink a freshly acquired lock, and release only unlinks the lock it owns.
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
  const token = newLockToken();
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  /** @type {LockOutcome} */
  let outcome = 'wait';

  while (outcome !== 'acquired') {
    const result = withReapMutex(lockPath, staleMs, deadline, () => {
      if (createLockFile(lockPath, token)) return /** @type {LockOutcome} */ ('acquired');
      try {
        const st = statSync(lockPath);
        if (st.isFile() && Date.now() - st.mtimeMs >= staleMs) {
          rmSync(lockPath, { force: true });
          return /** @type {LockOutcome} */ ('retry');
        }
      } catch (error) {
        /* c8 ignore next 4 -- race: lock disappeared or became unremovable between create and stat */
        if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') {
          return /** @type {LockOutcome} */ ('retry');
        }
      }
      return /** @type {LockOutcome} */ ('wait');
    });
    if (result === null) break;
    outcome = result;
    if (outcome === 'wait') {
      if (Date.now() >= deadline) break;
      sleepSync(LOCK_POLL_MS);
    }
  }
  if (outcome !== 'acquired') {
    throw new Error(`timed out waiting for config lock: ${lockPath}`);
  }

  try {
    return fn();
  } finally {
    withReapMutex(lockPath, staleMs, Date.now() + timeoutMs, () => {
      try {
        if (readLockOwner(lockPath) === token) {
          rmSync(lockPath, { force: true });
        }
      } catch {
        /* c8 ignore next 2 -- an unremovable lock is stale-reaped by the next waiter */
      }
    });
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
 * Reads the five top-level boolean feature flags with safe defaults.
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
    control: typeof raw.control === 'boolean' ? raw.control : FLAG_DEFAULTS.control,
  };
}

/**
 * Atomically updates `<dataDir>/config.json` under the config lock.
 * @param {string} file
 * @param {(current: Record<string, any>) => Record<string, any>} updater
 * @param {LockOptions & {afterSave?:()=>void,voiceIntent?:boolean}} [options]
 * @returns {Record<string, any>}
 */
export function updateConfig(file, updater, options) {
  return withConfigLock(
    file,
    () => {
      const current = loadRawConfig(file);
      const next = updater({ ...current });
      // Repeating a command (even "off" while already off) supersedes a
      // pending setup. UI preferences share config.json but have no such intent.
      if (options?.voiceIntent || current.voice !== next.voice)
        saveJson(file + '.voice-revision', randomUUID());
      saveJson(file, next);
      // An activation with model options must recognize its own write before
      // another process can save a newer voice-off request.
      options?.afterSave?.();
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
  updateConfig(file, (cur) => ({ ...cur, [name]: on }), {
    ...options,
    voiceIntent: name === 'voice',
  });
  return loadFlags(file);
}

/**
 * Atomically updates `config.tts` without modifying top-level feature flags.
 * @param {string} file
 * @param {(currentTts: Record<string, any>) => Record<string, any>} updater
 * @param {LockOptions & {afterSave?:()=>void}} [options]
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
    { ...options, voiceIntent: true }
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

/**
 * Whether `legacyVoiceFile` still needs its one-shot import into `file`: a valid legacy voice
 * object exists and `file` has no `tts` object yet.
 *
 * @param {string} file
 * @param {string} [legacyVoiceFile]
 * @returns {boolean}
 */
export function needsLegacyVoiceMigration(file, legacyVoiceFile) {
  if (!legacyVoiceFile || !existsSync(legacyVoiceFile)) return false;
  return !isObject(loadRawConfig(file).tts) && isObject(loadJson(legacyVoiceFile, null));
}

/**
 * Stops any running daemon before a pending voice migration renames the legacy
 * `src/voice/config.json` out from under older daemon code (which would otherwise fall back to
 * defaults), then runs the migration. If the daemon does not stop, the legacy file is left in
 * place and the error tells the user to stop it; the next run retries the same pending migration.
 *
 * @param {string} file
 * @param {{ legacyVoiceFile?: string, stateFile?: string }} [sources]
 * @param {() => Promise<boolean>} [stop]
 * @returns {Promise<{ migratedVoice: boolean, migratedBubble: boolean }>}
 */
export async function migrateLegacyConfigSafely(file, sources = {}, stop = stopDaemon) {
  if (needsLegacyVoiceMigration(file, sources.legacyVoiceFile) && !(await stop())) {
    throw new Error(
      'could not stop the running daemon to migrate the legacy voice config\nFix: node cli/echan.js daemon stop, then retry'
    );
  }
  return migrateLegacyConfig(file, sources);
}
