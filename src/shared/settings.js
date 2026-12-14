// The two switches in <data>/config.json: `voice` (speak replies) and `avatar` (the desktop app).
// Both default to off, so a fresh install does nothing until the user turns one on.
import { isObject } from './motions.js';
import { loadJson, saveJson } from './store.js';

export const SWITCHES = /** @type {const} */ (['voice', 'avatar']);

/** @typedef {{ voice: boolean, avatar: boolean }} Switches */

/** The file's object, or {} when it is missing, not JSON, or not an object. @param {string} file */
function load(file) {
  const data = loadJson(file, {});
  return isObject(data) ? data : {};
}

/**
 * @param {string} file
 * @returns {Switches}
 */
export function loadSwitches(file) {
  const object = load(file);
  return { voice: object.voice === true, avatar: object.avatar === true };
}

/**
 * Sets one switch and keeps every other key in the file.
 * @param {string} file @param {(typeof SWITCHES)[number]} name @param {boolean} on
 * @returns {Switches}
 */
export function setSwitch(file, name, on) {
  if (!SWITCHES.includes(name)) throw new Error(`unknown switch "${name}"`);
  saveJson(file, { ...load(file), [name]: on });
  return loadSwitches(file);
}
