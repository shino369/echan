// `echan setup`: records this clone for copied hooks, brings in an existing kyoten-voice config,
// and checks what each mode needs, with a Fix line for anything missing. It installs nothing.
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { saveJson } from '../src/shared/store.js';

/**
 * @typedef {{ name: string, ok: boolean, detail: string, fix?: string, required?: boolean }} Check
 * @typedef {{
 *   root: string, installFile: string, modelDir: string, voiceConfig?: string,
 *   nodeVersion?: string, has?: (cmd: string, flag?: string) => boolean, resolve?: (id: string) => string,
 *   speech?: () => string,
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

/** @param {SetupOptions} options @returns {{ checks: Check[], notes: string[] }} */
export function setup(options) {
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

  const userVoice = path.join(options.root, 'src', 'voice', 'config.json');
  if (options.voiceConfig) {
    if (existsSync(userVoice)) {
      notes.push(`kept ${userVoice} (already there; edit it, or remove it and run setup again)`);
    } else {
      copyFileSync(options.voiceConfig, userVoice);
      notes.push(`copied ${options.voiceConfig} to ${userVoice}`);
    }
  }

  const major = Number((options.nodeVersion ?? process.versions.node).split('.')[0]);
  let electron = true;
  let electronBin = true;
  try {
    const resolved = resolve('electron');
    if (!options.resolve) {
      electronBin = existsSync(path.join(path.dirname(resolved), 'path.txt'));
    }
  } catch {
    electron = false;
  }
  const speech = (options.speech ?? (() => 'speech'))();
  const speechFound = path.isAbsolute(speech) ? existsSync(speech) : has(speech, '--version');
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
      ok: existsSync(path.join(options.modelDir, 'rig.p2lrt')),
      detail: options.modelDir,
      fix: 'node cli/echan.js import <Echan.html> --model3 <layout.model3.json>',
    },
    {
      name: 'voice engine (speech.cpp)',
      ok: speechFound,
      detail: speech,
      fix: 'install speech.cpp and its weights (docs/voice.md), or set "speech" in src/voice/config.json',
    },
    {
      name: 'ffplay (voice without the avatar)',
      ok: has('ffplay', '-version'),
      detail: 'ffmpeg',
      fix: 'brew install ffmpeg (macOS) or winget install Gyan.FFmpeg (Windows)',
    },
  ];
  return { checks, notes };
}
