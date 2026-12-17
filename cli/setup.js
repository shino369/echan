// `echan setup`: records this clone for copied hooks, brings in an existing kyoten-voice config,
// and checks what each mode needs, with a Fix line for anything missing. It installs nothing.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  extractLegacyVoiceConfig,
  loadRawConfig,
  migrateLegacyConfigSafely,
  updateConfig,
} from '../src/shared/config.js';
import { BUILTIN_MODEL } from '../src/shared/models.js';
import { isObject } from '../src/shared/motions.js';
import { settingsPath } from '../src/shared/paths.js';
import { saveJson } from '../src/shared/store.js';

/**
 * @typedef {{ name: string, ok: boolean, detail: string, fix?: string, required?: boolean }} Check
 * @typedef {{
 *   root: string, installFile: string, modelDir: string, modelName?: string,
 *   modelOverride?: boolean, modelError?: string, configFile?: string,
 *   stateFile?: string, voiceConfig?: string, nodeVersion?: string,
 *   has?: (cmd: string, flag?: string) => boolean, resolve?: (id: string) => string,
 *   speech?: () => string, stopDaemon?: () => Promise<boolean>,
 * }} SetupOptions
 */

/** Clone files the hooks run; they refuse any that a group or others may write. */
const HOOK_RUNS = [
  ['src', 'daemon', 'main.js'],
  ['cli', 'echan.js'],
];

/**
 * Records [clone] in install.json, for hooks copied out of it (the kyoten plugin).
 * @param {string} installFile @param {string} clone
 */
export const recordClone = (installFile, clone) => saveJson(installFile, { schema: 1, clone });

/** True when [cmd] runs. @param {string} cmd @param {string} [flag] */
const runs = (cmd, flag = '-version') =>
  spawnSync(cmd, [flag], { stdio: 'ignore', windowsHide: true }).status === 0;

/** @param {SetupOptions} options @returns {Promise<{ checks: Check[], notes: string[], migratedVoice: boolean }>} */
export async function setup(options) {
  const has = options.has ?? runs;
  const resolve = options.resolve ?? createRequire(import.meta.url).resolve;
  /** @type {string[]} */
  const notes = [];
  recordClone(options.installFile, options.root);
  notes.push(`recorded this clone in ${options.installFile}`);

  /* c8 ignore next -- Windows has no mode bits */
  for (const parts of process.platform === 'win32' ? [] : HOOK_RUNS) {
    const file = path.join(options.root, ...parts);
    const mode = existsSync(file) ? statSync(file).mode : 0;
    if (mode & 0o022) {
      chmodSync(file, mode & 0o755);
      notes.push(`made ${file} writable only by you (the hooks refuse it otherwise)`);
    }
  }

  const configFile = options.configFile ?? settingsPath();
  const stateFile = options.stateFile ?? path.join(path.dirname(configFile), 'state.json');
  const legacyVoice = path.join(options.root, 'src', 'voice', 'config.json');
  const migrated = await migrateLegacyConfigSafely(
    configFile,
    { legacyVoiceFile: legacyVoice, stateFile },
    options.stopDaemon
  );
  if (migrated.migratedVoice) {
    notes.push(`migrated ${legacyVoice} into ${configFile} (renamed legacy file to .migrated)`);
  }

  if (options.voiceConfig) {
    const existing = loadRawConfig(configFile);
    if (isObject(existing.tts)) {
      notes.push(`kept ${configFile} (tts already configured; edit it directly)`);
    } else {
      if (!existsSync(options.voiceConfig)) {
        throw new Error(`voice config not found: ${options.voiceConfig}`);
      }
      /** @type {unknown} */
      let legacy;
      try {
        legacy = JSON.parse(readFileSync(options.voiceConfig, 'utf8'));
      } catch (error) {
        throw new Error(`invalid voice config JSON: ${options.voiceConfig}`, { cause: error });
      }
      if (!isObject(legacy)) {
        throw new Error(`voice config must be a JSON object: ${options.voiceConfig}`);
      }
      const { tts, progress } = extractLegacyVoiceConfig(legacy);
      updateConfig(configFile, (cur) => ({
        ...cur,
        ...(typeof cur.progress !== 'boolean' && typeof progress === 'boolean' ? { progress } : {}),
        tts,
      }));
      notes.push(`imported ${options.voiceConfig} into ${configFile}`);
    }
  }

  const major = Number((options.nodeVersion ?? process.versions.node).split('.')[0]);
  let electron = true;
  let electronBin = true;
  try {
    const resolved = resolve('electron');
    electronBin = existsSync(path.join(path.dirname(resolved), 'path.txt'));
  } catch {
    electron = false;
  }
  const speech = (options.speech ?? (() => 'speech'))();
  const speechFound = path.isAbsolute(speech) ? existsSync(speech) : has(speech, '--version');
  const modelName = options.modelName ?? BUILTIN_MODEL;
  const modelOk = !options.modelError && existsSync(path.join(options.modelDir, 'rig.p2lrt'));
  /** @type {string} */
  let modelFix;
  if (options.modelError)
    modelFix = 'echan model (lists installed models), then echan model <name>';
  else if (options.modelOverride)
    modelFix = `unset ECHAN_MODEL, or import into that folder (echan import <model> --out ${options.modelDir})`;
  else if (modelName === BUILTIN_MODEL)
    modelFix = 'echan fetch (downloads the built-in E-chan model)';
  else
    modelFix = `echan model echan, or re-import "${modelName}" (echan import <model> --name ${modelName})`;
  /** @type {Check[]} */
  const checks = [
    {
      name: 'Node.js 24 or later',
      ok: major >= 24,
      detail: `found ${options.nodeVersion ?? process.versions.node}`,
      fix: 'install Node.js 24 (https://nodejs.org)',
      required: true,
    },
    {
      name: 'dependencies',
      ok: electron && electronBin,
      detail: !electron ? 'missing' : electronBin ? 'installed' : 'Electron binary not downloaded',
      fix: electron ? 'pnpm exec install-electron (in the clone)' : 'pnpm install (in the clone)',
      required: true,
    },
    {
      name: 'avatar model',
      ok: modelOk,
      detail: options.modelError ?? options.modelDir,
      fix: modelFix,
    },
    {
      name: 'voice engine (speech.cpp)',
      ok: speechFound,
      detail: speech,
      fix: `echan voice install (installs speech.cpp; weights: docs/voice.md), or set "tts.speech" in ${configFile}`,
    },
    {
      name: 'ffplay (voice without the avatar)',
      ok: has('ffplay', '-version'),
      detail: 'ffmpeg',
      fix: 'brew install ffmpeg (macOS) or winget install Gyan.FFmpeg (Windows)',
    },
  ];
  return { checks, notes, migratedVoice: migrated.migratedVoice };
}
