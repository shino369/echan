// Small JSON files in the data folder: config.json, state.json, and motions.user.json.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * @template T
 * @param {string} file
 * @param {T} fallback returned when the file is missing or not JSON
 * @returns {any}
 */
export function loadJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Writes through a temporary file and a rename, so a crash never leaves half a file. */
export function saveJson(/** @type {string} */ file, /** @type {unknown} */ data) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * Adds or replaces cue [name] in motions.user.json (written by the `define` op with save).
 * @param {string} file @param {string} name @param {unknown} spec
 */
export function saveUserCue(file, name, spec) {
  const current = loadJson(file, null);
  const cues = current && typeof current.cues === 'object' ? current.cues : {};
  saveJson(file, { schema: 1, cues: { ...cues, [name]: spec } });
}

/**
 * @template {unknown[]} A
 * @param {(...args: A) => void} fn
 * @param {number} ms
 */
export function debounce(fn, ms) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {A | null} */
  let pending = null;
  const run = () => {
    clearTimeout(timer);
    if (pending) {
      const args = pending;
      pending = null;
      fn(...args);
    }
  };
  /** @param {A} args */
  const debounced = (...args) => {
    pending = args;
    clearTimeout(timer);
    timer = setTimeout(run, ms);
  };
  debounced.flush = run;
  return debounced;
}
