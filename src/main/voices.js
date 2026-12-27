// The tray and avatar show fixed speech and whisper routes for English
// and Mandarin. Japanese offers installed models and codec-compatible voices.
import { execFile } from 'node:child_process';
import { closeSync, openSync, readdirSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { normPath } from '../shared/paths.js';
import { FIXED_VOICES, MODEL_PRESETS, OWN_VOICE_NAME, VOICE_PRESETS } from '../voice/config.js';

/**
 * @typedef {{ name: string, summary: string, active: boolean, readOnly?: boolean }} Choice
 * @typedef {{ language?: import('../voice/config.js').VoiceLanguage, model: string, engine: string, voice?: string, voiceFile?: string,
 *   irodori?: { steps?: number | null } }}
 *   ActiveConfig
 */

/** @param {string} p */
const expandHome = (p) =>
  p.startsWith('~/') || p.startsWith('~\\') ? path.join(homedir(), p.slice(2)) : p;

/** A model given as a file rather than a `speech models` name. @param {string} model */
const isFile = (model) => model.includes('/') || model.includes('\\') || /\.gguf$/i.test(model);

/**
 * `speech models --json`, or null when speech.cpp is missing or prints something else.
 * @param {string} speech
 * @param {(cmd: string, args: string[], options?: object) => Promise<{ stdout: string }>} [run]
 */
export async function readCatalog(speech, run = promisify(execFile)) {
  try {
    const { stdout } = await run(speech, ['models', '--json'], {
      windowsHide: true,
      timeout: 10_000,
    });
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
    if (typeof m?.name !== 'string' || !Array.isArray(m.files)) continue;
    for (const f of m.files) {
      if (f?.fetched !== true || typeof f.type !== 'string') continue;
      names.add(`${m.name}:${f.type}`);
      if (f.type === m.type) names.add(m.name);
    }
  }
  return names;
}

/** speech.cpp voice file architectures, by the engine whose codec they hold. */
const VOICE_ARCH = /** @type {Record<string, 'drama' | 'irodori'>} */ ({
  'drama3-voice': 'drama',
  'irodori-tts-voice': 'irodori',
});

/**
 * The engine a `.voice.gguf` is for, from its first GGUF key (`general.architecture`, a string);
 * null when the file is missing, not GGUF, or for another model.
 * @param {string} file @returns {'drama' | 'irodori' | null}
 */
export function voiceCodec(file) {
  const head = Buffer.alloc(512);
  let size = 0;
  try {
    const fd = openSync(file, 'r');
    try {
      size = readSync(fd, head, 0, head.length, 0);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  /** A GGUF string at [at], with where it ends; null past the bytes read. @param {number} at */
  const str = (at) => {
    if (at + 8 > size) return null;
    const len = head.readBigUInt64LE(at);
    if (len > BigInt(size - at - 8)) return null;
    const end = at + 8 + Number(len);
    return { text: head.toString('utf8', at + 8, end), end };
  };
  if (size < 24 || head.toString('latin1', 0, 4) !== 'GGUF') return null;
  if (head.readUInt32LE(4) < 2 || head.readBigUInt64LE(16) < 1n) return null;
  const key = str(24);
  if (key?.text !== 'general.architecture' || key.end + 4 > size) return null;
  if (head.readUInt32LE(key.end) !== 8) return null; // 8: string
  const arch = str(key.end + 4)?.text ?? '';
  return Object.hasOwn(VOICE_ARCH, arch) ? VOICE_ARCH[arch] : null;
}

/** The `.voice.gguf` files in [dir], or none. @param {string} dir */
const listVoiceFiles = (dir) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/** @param {string} normal @param {string} whisper @returns {Choice[]} */
function fixedChoices(normal, whisper) {
  if (normal === whisper)
    return [{ name: normal, summary: 'speech and whisper', active: true, readOnly: true }];
  return [
    { name: normal, summary: 'speech', active: true, readOnly: true },
    { name: whisper, summary: 'whisper', active: false, readOnly: true },
  ];
}

/**
 * @param {{ config: ActiveConfig, catalog: unknown, voiceDir: string,
 *   exists: (file: string) => boolean, voiceFiles?: () => string[],
 *   userVoicesDir?: string, userVoiceFiles?: () => string[],
 *   codecOf?: (file: string) => string | null }} options
 * @returns {{ models: Choice[], voices: Choice[] }}
 */
export function voiceChoices({
  config,
  catalog,
  voiceDir,
  exists,
  voiceFiles = () => listVoiceFiles(path.join(voiceDir, 'voices')),
  userVoicesDir,
  userVoiceFiles = () => (userVoicesDir ? listVoiceFiles(userVoicesDir) : []),
  codecOf = voiceCodec,
}) {
  if (config.language === 'en' || config.language === 'zh') {
    const { model, voice, whisperModel, whisperVoice } = FIXED_VOICES[config.language];
    return { models: fixedChoices(model, whisperModel), voices: fixedChoices(voice, whisperVoice) };
  }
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
    const sameModel = isFile(preset.model)
      ? normPath(expandHome(preset.model)) === normPath(expandHome(config.model))
      : expandHome(preset.model) === expandHome(config.model);
    /** @type {boolean} */
    const active = !activeFound && sameModel && (preset.steps === null || preset.steps === steps);
    activeFound ||= active;
    models.push({ name, summary: preset.summary, active });
  }
  const engine = /** @type {'drama' | 'irodori'} */ (config.engine);
  const active = config.voiceFile ? normPath(path.resolve(voiceDir, config.voiceFile)) : '';
  const voices = Object.entries(VOICE_PRESETS)
    .filter(([, preset]) => exists(path.join(voiceDir, preset[engine])))
    .map(([name, preset]) => ({
      name,
      summary: preset.summary,
      active:
        name === config.voice &&
        (!active || active === normPath(path.resolve(voiceDir, preset[engine]))),
    }));
  // Own voices (voice.js import or make): every other file in voices/ or models/voices/ made for
  // this codec, deduplicated case-insensitively against presets and earlier entries.
  const presetFiles = new Set(
    Object.values(VOICE_PRESETS).flatMap((p) =>
      [p.drama, p.irodori].map((f) => path.basename(f).toLowerCase())
    )
  );
  const seen = new Set(Object.keys(VOICE_PRESETS).map((name) => name.toLowerCase()));
  /**
   * @param {string} file @param {string} full @param {string} where
   */
  const addOwn = (file, full, where) => {
    if (!file.endsWith('.voice.gguf') || presetFiles.has(file.toLowerCase())) return;
    const name = file.slice(0, -'.voice.gguf'.length);
    const lower = name.toLowerCase();
    if (!OWN_VOICE_NAME.test(name) || seen.has(lower)) return; // `echan voice voice` could not pick it
    if (codecOf(full) !== engine) return;
    seen.add(lower);
    voices.push({
      name,
      summary: `your voice (${where}/${file})`,
      active: normPath(full) === active,
    });
  };
  for (const file of voiceFiles().sort()) {
    addOwn(file, path.resolve(voiceDir, 'voices', file), 'voices');
  }
  // Imported voices live in `<dataDir>/models/voices/<name>.voice.gguf`.
  if (userVoicesDir) {
    for (const file of userVoiceFiles().sort()) {
      addOwn(file, path.resolve(userVoicesDir, file), 'models/voices');
    }
  }
  return { models, voices };
}
