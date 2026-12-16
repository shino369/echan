// Model library: imported models live in <dataDir>/models/avatars/<name>/, the built-in E-chan model
// in <dataDir>/model/, and config.json "model" picks which one the app loads.
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { loadRawConfig, updateConfig } from './config.js';
import { avatarsDir, modelDir, settingsPath } from './paths.js';

export const BUILTIN_MODEL = 'echan';
/** Files a folder needs to be listed and loaded as a model (web_ui.json is optional). */
export const MODEL_RIG_FILES = ['p2l.js', 'p2l_runtime.wasm', 'rig.json', 'rig.p2lrt'];
const BAD_NAME_CHARS = /[\\/<>:"|?*]/;
export const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const MAX_NAME = 80;

/** Path-forbidden or control character (never allowed in a model folder name). @param {string} ch */
const isBadNameChar = (ch) => BAD_NAME_CHARS.test(ch) || ch.charCodeAt(0) < 0x20;

/** @param {unknown} name @returns {name is string} */
export function validModelName(name) {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= MAX_NAME &&
    name === name.trim() &&
    name !== '.' &&
    name !== '..' &&
    !name.startsWith('.') &&
    !name.endsWith('.') &&
    !Array.from(name).some(isBadNameChar) &&
    !RESERVED_NAME.test(name)
  );
}

/**
 * A default library name from an import source: `Echan.html` -> `Echan`,
 * `大肥鱼.model3.json` -> `大肥鱼`, a folder -> its base name, cleaned of path-forbidden chars.
 * @param {string} target
 */
export function deriveModelName(target) {
  const base =
    String(target)
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .pop() ?? '';
  const stem = /\.html?$/i.test(base)
    ? base.replace(/\.html?$/i, '')
    : /\.model3\.json$/i.test(base)
      ? base.slice(0, -'.model3.json'.length)
      : /\.json$/i.test(base)
        ? base.replace(/\.json$/i, '')
        : base;
  const cleaned = Array.from(stem, (ch) => (isBadNameChar(ch) ? '-' : ch))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\s.]+$/g, '')
    .slice(0, MAX_NAME)
    .replace(/[\s.]+$/g, '');
  return validModelName(cleaned) ? cleaned : 'model';
}

/**
 * The folder holding model [name]: the built-in `echan` model or a library folder.
 * @param {string} name
 * @param {Parameters<typeof avatarsDir>[0]} [ctx]
 */
export const modelDirFor = (name, ctx) =>
  name === BUILTIN_MODEL ? modelDir(ctx) : path.join(avatarsDir(ctx), name);

/** @param {string} dir */
export function isModelDir(dir) {
  return MODEL_RIG_FILES.every((file) => existsSync(path.join(dir, file)));
}

/** @param {Parameters<typeof avatarsDir>[0]} [ctx] @returns {string[]} */
function libraryNames(ctx) {
  const dir = avatarsDir(ctx);
  /** @type {import('node:fs').Dirent[]} */
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  /** @param {import('node:fs').Dirent} e */
  const isFolder = (e) => {
    if (e.isDirectory()) return true;
    if (!e.isSymbolicLink()) return false;
    try {
      return statSync(path.join(dir, e.name)).isDirectory();
    } catch {
      return false;
    }
  };
  return entries
    .filter((e) => e.name !== BUILTIN_MODEL && validModelName(e.name) && isFolder(e))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Installed runnable models for the tray submenu and `echan model`: the built-in model first
 * (when present), then library folders sorted by name, each marked active when it is [active].
 * @param {{ ctx?: Parameters<typeof avatarsDir>[0], active?: string | null }} [options]
 * @returns {{ name: string, dir: string, summary: string, active: boolean }[]}
 */
export function modelChoices({ ctx, active = null } = {}) {
  /** @type {{ name: string, dir: string, summary: string, active: boolean }[]} */
  const choices = [];
  const builtin = modelDir(ctx);
  if (isModelDir(builtin)) {
    choices.push({
      name: BUILTIN_MODEL,
      dir: builtin,
      summary: 'built-in E-chan model',
      active: active === BUILTIN_MODEL,
    });
  }
  for (const name of libraryNames(ctx)) {
    const dir = path.join(avatarsDir(ctx), name);
    if (!isModelDir(dir)) continue;
    choices.push({ name, dir, summary: `models/avatars/${name}`, active: active === name });
  }
  return choices;
}

/**
 * Model name stored in config.json (`echan` when unset).
 * @param {string} [configFile]
 */
export function configuredModelName(configFile = settingsPath()) {
  const raw = loadRawConfig(configFile);
  return raw.model === undefined ? BUILTIN_MODEL : raw.model;
}

/**
 * Validates that [name] is an installed model and saves it as `model` in config.json.
 * @param {string} name
 * @param {{
 *   ctx?: Parameters<typeof avatarsDir>[0], configFile?: string,
 *   lockOptions?: { lockTimeoutMs?: number, staleMs?: number }
 * }} [options]
 */
export function selectModel(name, { ctx, configFile = settingsPath(ctx), lockOptions } = {}) {
  const result = resolveModel(name, { ctx });
  updateConfig(configFile, (cur) => ({ ...cur, model: name }), lockOptions);
  return result;
}

/**
 * Validates that [name] is an installed model and returns its folder, without saving anything.
 * @param {string} name
 * @param {{ ctx?: Parameters<typeof avatarsDir>[0] }} [options]
 */
export function resolveModel(name, { ctx } = {}) {
  if (!validModelName(name)) {
    throw new Error(
      `invalid model name ${JSON.stringify(name)}\nFix: names are folder names without slashes or leading dots`
    );
  }
  const choices = modelChoices({ ctx, active: name });
  if (!choices.some((c) => c.name === name)) {
    const names = choices.map((c) => c.name);
    throw new Error(
      `model "${name}" is not installed\nFix: ${
        names.length
          ? `use one of: ${names.join(', ')} (echan model <name>)`
          : 'echan import <model> (or echan fetch) to add one'
      }`
    );
  }
  return { name, dir: modelDirFor(name, ctx) };
}

/**
 * The model folder the app starts with: ECHAN_MODEL if set, else config.json "model"
 * (default built-in `echan`). Throws a Fix-bearing error when the chosen folder is missing.
 * @param {{ ctx?: Parameters<typeof avatarsDir>[0], env?: NodeJS.ProcessEnv, configFile?: string }} [options]
 */
export function initialModel({ ctx, env = process.env, configFile = settingsPath(ctx) } = {}) {
  if (env.ECHAN_MODEL) {
    return { name: null, dir: path.resolve(env.ECHAN_MODEL), override: true };
  }
  const name = configuredModelName(configFile);
  if (!validModelName(name)) {
    throw new Error(
      `invalid model name in config.json: ${JSON.stringify(name)}\nFix: echan model <name>`
    );
  }
  const dir = modelDirFor(name, ctx);
  if (!isModelDir(dir)) {
    throw new Error(
      `model "${name}" is not installed at ${dir}\nFix: echan model <name>, or echan fetch / echan import to install one`
    );
  }
  return { name, dir, override: false };
}
