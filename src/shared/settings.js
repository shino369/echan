// The two switches in <data>/config.json: `voice` (speak replies) and `avatar` (the desktop app).
// Both default to off, so a fresh install does nothing until the user turns one on.
import { loadJson, saveJson } from './store.js';

export const SWITCHES = /** @type {const} */ (['voice', 'avatar']);

/** @typedef {{ voice: boolean, avatar: boolean }} Switches */

/**
 * @param {string} file
 * @returns {Switches}
 */
export function loadSwitches(file) {
  const data = loadJson(file, {});
  const object = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  return { voice: object.voice === true, avatar: object.avatar === true };
}

/**
 * Sets one switch and keeps every other key in the file.
 * @param {string} file @param {(typeof SWITCHES)[number]} name @param {boolean} on
 * @returns {Switches}
 */
export function setSwitch(file, name, on) {
  if (!SWITCHES.includes(name)) throw new Error(`unknown switch "${name}"`);
  const data = loadJson(file, {});
  const object = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  saveJson(file, { ...object, [name]: on });
  return loadSwitches(file);
}
