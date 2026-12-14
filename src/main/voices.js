// The tray's Voice model and Voice submenus: model presets whose weights are already on this
// machine (so a click never starts a large download) and voices with a file for the current
// engine's codec.
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { MODEL_PRESETS, VOICE_PRESETS } from '../voice/config.js';

/**
 * @typedef {{ name: string, summary: string, active: boolean }} Choice
 * @typedef {{ model: string, engine: string, voice?: string, irodori?: { steps?: number | null } }}
 *   ActiveConfig
 */

/** @param {string} p */
const expandHome = (p) => (p.startsWith('~/') ? path.join(homedir(), p.slice(2)) : p);

/** A model given as a file rather than a `speech models` name. @param {string} model */
const isFile = (model) => model.includes('/') || model.endsWith('.gguf');

/**
 * `speech models --json`, or null when speech.cpp is missing or prints something else.
 * @param {string} speech
 * @param {(cmd: string, args: string[]) => Promise<{ stdout: string }>} [run]
 */
export async function readCatalog(speech, run = promisify(execFile)) {
  try {
    const { stdout } = await run(speech, ['models', '--json']);
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

/**
 * Catalog names that are fetched: `name` when its default type is, and `name:type` for each.
 * @param {unknown} catalog
 */
export function fetchedModels(catalog) {
  /** @type {Set<string>} */
  const names = new Set();
  const models = /** @type {{ models?: unknown }} */ (catalog ?? {}).models;
  if (!Array.isArray(models)) return names;
  for (const m of models) {
    for (const f of m.files ?? []) {
      if (!f.fetched) continue;
      names.add(`${m.name}:${f.type}`);
      if (f.type === m.type) names.add(m.name);
    }
  }
  return names;
}

/**
 * @param {{ config: ActiveConfig, catalog: unknown, voiceDir: string,
 *   exists: (file: string) => boolean }} options
 * @returns {{ models: Choice[], voices: Choice[] }}
 */
export function voiceChoices({ config, catalog, voiceDir, exists }) {
  const fetched = fetchedModels(catalog);
  const steps = config.irodori?.steps ?? null;
  let activeFound = false;
  /** @type {Choice[]} */
  const models = [];
  for (const [name, preset] of Object.entries(MODEL_PRESETS)) {
    if (name === 'drama') continue; // alias of drama-3-ja
    const installed = isFile(preset.model)
      ? exists(expandHome(preset.model))
      : fetched.has(preset.model);
    if (!installed) continue;
    /** @type {boolean} */
    const active =
      !activeFound &&
      expandHome(preset.model) === expandHome(config.model) &&
      (preset.steps === null || preset.steps === steps);
    activeFound ||= active;
    models.push({ name, summary: preset.summary, active });
  }
  const engine = /** @type {'drama' | 'irodori'} */ (config.engine);
  const voices = Object.entries(VOICE_PRESETS)
    .filter(([, preset]) => exists(path.join(voiceDir, preset[engine])))
    .map(([name, preset]) => ({ name, summary: preset.summary, active: name === config.voice }));
  return { models, voices };
}
