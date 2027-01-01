#!/usr/bin/env node
/**
 * voice.js on [--model M] [--device D] [--steps N] [--codec-decoder D] | off | status | stop | model [M] [--device D] [--steps N] [--codec-decoder D] | voice [name] | asr [qwen|cohere|off] | test [--harness H] "<text>" | make [--pick N] | import <audio> [options]
 *
 * The engine (speech serve) runs only when the user turns it on;
 * the Stop hook never starts it. With style.tagger "local", `on` also starts
 * llama-server for the tagger.
 */
import { spawn as spawnChild, spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { loadRawConfig, migrateLegacyConfigSafely, updateTtsConfig } from '../shared/config.js';
import { withFileLock } from '../shared/file-lock.js';
import { voiceCodec } from '../main/voices.js';
import { RESERVED_NAME } from '../shared/models.js';
import { isObject } from '../shared/motions.js';
import { normPath, settingsPath, statePath, userVoicesDir } from '../shared/paths.js';
import {
  CODEC_DECODERS,
  DEFAULTS,
  FIXED_VOICES,
  MODEL_PRESETS,
  OWN_VOICE_NAME,
  VOICE_PRESETS,
  detectEngine,
  irodoriVersion,
  isPddModel,
  loadConfig,
  resolveModelPreset,
} from './config.js';
import {
  claimGeneration,
  stopRecorded,
  matchesSpeechServer,
  lsofHasPid,
  sameSpeechProcess,
  ownedStop,
  speechPort,
} from './proc.js';
import { toSpeech } from './speech.js';
import { readJevKey, resolveTagger } from './tag.js';
import { voxCommand } from './vox.js';
import { kittenPaths, workerCommand } from './english.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// ECHAN_VOICE_DIR points at another voice folder (its config.json, voices, and pid records), the
// same folder the daemon and the tray read; tests use it.
const DIR = process.env.ECHAN_VOICE_DIR ? path.resolve(process.env.ECHAN_VOICE_DIR) : HERE;
const STATE_DIR = path.join(DIR, 'state');
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** @typedef {import('./config.js').VoiceConfig} VoiceConfig */
/** @typedef {{check:()=>void,saved:()=>void}} ActivationGuard */
/** @typedef {{before: Record<string,any>, after: Record<string,any>}} TtsEdit */

/**
 * @param {VoiceConfig} config
 * @param {boolean} hasVoice
 * @returns {[string, string[]]}
 */
export function engineArgs(config, hasVoice) {
  const args = [
    'serve',
    config.model,
    ...(config.asr ? [config.asr] : []),
    '--host',
    '127.0.0.1',
    '--port',
    String(config.port),
  ];
  if (config.device) args.push('--device', config.device);
  if (hasVoice) args.push('--add-voice', `${config.voice}=${config.voiceFile}`);
  return [config.speech, args];
}

/**
 * @param {VoiceConfig} config
 * @returns {[string, string[]]}
 */
export function localArgs(config) {
  const url = new URL(config.tagger.local.url);
  if (!LOOPBACK.has(url.hostname)) {
    throw new Error(`tagger.local.url must be a loopback address, not ${url.hostname}`);
  }
  return [
    config.tagger.local.server,
    [
      '-m',
      config.tagger.local.model,
      '--host',
      '127.0.0.1',
      '--port',
      url.port || '80',
      '-c',
      '8192',
    ],
  ];
}

/**
 * @typedef {{
 *   pid?: number,
 *   unref: () => void,
 *   ref?: () => void,
 *   kill?: (signal: NodeJS.Signals) => boolean,
 *   once?: (event: string, listener: (...args: any[]) => void) => unknown,
 * }} SpawnedChild
 */

/** @typedef {{ ok: boolean, message: string }} StartResult */

/**
 * Start the engine detached unless it already answers, then wait for it.
 *
 * @param {VoiceConfig} config
 * @param {{
 *   up: () => Promise<boolean>,
 *   spawn: (cmd: string, args: string[], options: object) => SpawnedChild,
 *   writePid: (name: string, pid: number) => void,
 *   exists: (file: string) => boolean,
 *   pollMs?: number,
 *   deadlineMs?: number,
 * }} deps
 * @returns {Promise<StartResult>}
 */
export async function startEngine(config, deps) {
  const hasVoice = deps.exists(config.voiceFile);
  const note = hasVoice
    ? ''
    : ` (no voice file at ${config.voiceFile}: run voice.js make or voice.js import)`;
  if (await deps.up()) {
    return { ok: true, message: `engine already up on port ${config.port}${note}` };
  }
  const [cmd, args] = engineArgs(config, hasVoice);
  const child = deps.spawn(cmd, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  /** @type {{ spawnError: Error | null, exited: { code: number | null, signal: string | null } | null }} */
  const proc = { spawnError: null, exited: null };
  child.once?.('error', (error) => {
    proc.spawnError = error;
  });
  child.once?.('exit', (code, signal) => {
    proc.exited = { code, signal };
  });
  if (child.pid) deps.writePid('server.pid', child.pid);
  child.unref();
  const deadline = Date.now() + (deps.deadlineMs ?? 180_000);
  while (Date.now() < deadline) {
    if (proc.spawnError) {
      return { ok: false, message: `engine could not start (${proc.spawnError.message})${note}` };
    }
    if (proc.exited) {
      return {
        ok: false,
        message: `engine exited (${proc.exited.code ?? proc.exited.signal}) before answering on port ${config.port}${note}`,
      };
    }
    if (await deps.up()) return { ok: true, message: `engine up on port ${config.port}${note}` };
    await new Promise((resolve) => setTimeout(resolve, deps.pollMs ?? 1000));
  }
  // Stop a timed-out child before a rollback starts another server on the same port.
  if (!proc.exited && child.once && child.kill?.('SIGKILL')) {
    child.ref?.();
    await new Promise((resolve) => child.once?.('exit', () => resolve(undefined)));
  }
  return {
    ok: false,
    message: `engine did not answer on port ${config.port}; see ${path.join(STATE_DIR, 'voice.log')}${note}`,
  };
}

/**
 * Start the local tagger (`llama-server`) detached unless it already answers on
 * `config.tagger.local.url`, so reloads never spawn a duplicate or clobber `tagger.pid`.
 *
 * @param {VoiceConfig} config
 * @param {{
 *   up: () => Promise<boolean>,
 *   spawn: (cmd: string, args: string[], options: object) => SpawnedChild,
 *   writePid: (name: string, pid: number) => void,
 *   pollMs?: number,
 *   deadlineMs?: number,
 * }} deps
 * @returns {Promise<StartResult>}
 */
export async function startLocalTagger(config, deps) {
  if (await deps.up()) {
    return { ok: true, message: `local tagger already up on ${config.tagger.local.url}` };
  }
  const [cmd, args] = localArgs(config);
  const child = deps.spawn(cmd, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  /** @type {{ spawnError: Error | null, exited: { code: number | null, signal: string | null } | null }} */
  const proc = { spawnError: null, exited: null };
  child.once?.('error', (error) => {
    proc.spawnError = error;
  });
  child.once?.('exit', (code, signal) => {
    proc.exited = { code, signal };
  });
  if (child.pid) deps.writePid('tagger.pid', child.pid);
  child.unref();
  const url = config.tagger.local.url;
  const deadline = Date.now() + (deps.deadlineMs ?? 180_000);
  while (Date.now() < deadline) {
    if (proc.spawnError) {
      return {
        ok: false,
        message: `local tagger could not start (${proc.spawnError.message}); tone tags fall back to rules`,
      };
    }
    if (proc.exited) {
      return {
        ok: false,
        message: `local tagger exited (${proc.exited.code ?? proc.exited.signal}) before answering on ${url}; tone tags fall back to rules`,
      };
    }
    if (await deps.up()) return { ok: true, message: `local tagger up on ${url}` };
    await new Promise((resolve) => setTimeout(resolve, deps.pollMs ?? 1000));
  }
  return {
    ok: false,
    message: `local tagger did not answer on ${url}; tone tags fall back to rules`,
  };
}

/**
 * Stop playback (advancing generation so any waiting say.js exits) and the
 * speech engine (`server.pid`), leaving any local tagger (`llama-server`) alone.
 *
 * @param {string} stateDir
 * @param {{ stop?: typeof stopRecorded, claim?: typeof claimGeneration }} [deps]
 */
export function stopSpeechEngine(stateDir, deps = {}) {
  const stop = deps.stop ?? stopRecorded;
  if (deps.claim) deps.claim(stateDir);
  else if (!deps.stop) claimGeneration(stateDir);
  stop(path.join(stateDir, 'say.pid'), { say: ['say.js'], player: ['ffplay'] });
  stop(path.join(stateDir, 'server.pid'), { say: ['speech'] });
}

/**
 * Stop the running speech server, wait until it stops answering on `config.port`
 * so the port and VRAM are released, then start the newly configured model.
 *
 * @param {VoiceConfig} config
 * @param {string} stateDir
 * @param {Parameters<typeof startEngine>[1] & {
 *   stop?: typeof stopRecorded,
 *   claim?: typeof claimGeneration,
 *   listening?: () => Promise<boolean>,
 *   stopDeadlineMs?: number,
 * }} deps
 * @returns {Promise<StartResult>}
 */
export async function reloadEngine(config, stateDir, deps) {
  stopSpeechEngine(stateDir, { stop: deps.stop, claim: deps.claim });
  const pollMs = deps.pollMs ?? 200;
  const stopDeadline = Date.now() + (deps.stopDeadlineMs ?? 15_000);
  const listening = deps.listening ?? deps.up;
  while (Date.now() < stopDeadline) {
    if (!(await listening())) return startEngine(config, deps);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return {
    ok: false,
    message: `previous engine did not stop on port ${config.port}; run voice.js off and retry`,
  };
}

/**
 * Stop playback (advancing generation so any waiting say.js exits), then the
 * engine and the local tagger when they are still ours.
 *
 * @param {string} stateDir
 * @param {{ stop?: typeof stopRecorded, claim?: typeof claimGeneration }} [deps]
 */
export function stopEngine(stateDir, deps = {}) {
  const stop = deps.stop ?? stopRecorded;
  stopSpeechEngine(stateDir, deps);
  stop(path.join(stateDir, 'tagger.pid'), { say: ['llama-server'] });
}

/**
 * Stop playback and the engine, then wait until the engine stops answering on `config.port`.
 * A leftover engine without `server.pid` (for example after moving the voice folder) would
 * otherwise keep serving, and `off` would report success while it still answers.
 *
 * @param {VoiceConfig} config
 * @param {string} stateDir
 * @param {{
 *   stop?: (stateDir: string) => void,
 *   up?: () => Promise<boolean>,
 *   pollMs?: number,
 *   deadlineMs?: number,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 * }} [deps]
 * @returns {Promise<boolean>} true when the engine stopped answering (or was already down)
 */
export async function stopEngineAndWait(config, stateDir, deps = {}) {
  (deps.stop ?? stopEngine)(stateDir);
  const up = deps.up ?? (() => engineUp(config.port));
  const pollMs = deps.pollMs ?? 200;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  // A hand-edited config can hold anything (a string makes `now() >= deadline` false forever).
  const timeoutMs =
    Number.isFinite(config.stopTimeoutMs) && config.stopTimeoutMs >= 0
      ? config.stopTimeoutMs
      : DEFAULTS.stopTimeoutMs;
  const deadline = now() + (deps.deadlineMs ?? timeoutMs);
  for (;;) {
    if (!(await up())) return true;
    if (now() >= deadline) return false;
    await sleep(pollMs);
  }
}

/**
 * @param {VoiceConfig} config
 * @param {{ up: boolean, key: string | null, voiceFile: boolean }} facts
 * @returns {string[]}
 */
export function statusLines(config, facts) {
  if (config.language === 'en' || config.language === 'zh') {
    const english = config.language === 'en';
    return [
      'language: ' + config.language,
      english ? ENGLISH_ON : MANDARIN_ON,
      'tagger: ' + (config.style ? 'local (automatic expression)' : 'off (style is null)'),
      'speech.cpp: ' + (facts.up ? 'up' : 'down') + ' (port ' + config.port + ')',
      'ASR: ' +
        (config.verifyTakes && config.asr ? config.asr + ' (final and manual speech)' : 'off'),
    ];
  }
  let tagger = 'off (style is null)';
  if (config.style) {
    const used = resolveTagger(config.style, facts.key);
    if (used === 'jev') tagger = 'jev (key found)';
    else if (used === 'agy') {
      tagger = `agy (${config.tagger?.agy?.model ?? 'gemini-helium-low'})`;
    } else if (config.style.tagger === 'jev' || config.style.tagger === undefined) {
      tagger = `${used} (jev has no key: set TYPESAFE_API_KEY or the Keychain item)`;
    } else tagger = used;
    if (config.jev === false) {
      tagger = `${tagger} (jev off: all speech rewritten by ${config.spoken.writer})`;
    }
  }
  const engineMeta = [
    `port ${config.port}`,
    path.basename(config.model),
    config.engine,
    ...(config.engine === 'irodori' &&
    !isPddModel(config.model) &&
    typeof config.irodori?.steps === 'number' &&
    config.irodori.steps > 0
      ? [`steps=${config.irodori.steps}`]
      : []),
    ...(config.engine === 'irodori' &&
    isPddModel(config.model) &&
    typeof config.irodori?.codecDecoder === 'string' &&
    config.irodori.codecDecoder
      ? [`decoder=${config.irodori.codecDecoder}`]
      : []),
    ...(config.device ? [config.device] : []),
  ].join(', ');
  return [
    `engine: ${facts.up ? 'up' : 'down'} (${engineMeta})`,
    `voice file: ${facts.voiceFile ? `${config.voice} (${config.voiceFile})` : 'missing (run voice.js make or voice.js import)'}`,
    `tagger: ${tagger}`,
  ];
}

const { en, zh } = FIXED_VOICES;
const ENGLISH_ON = `English: on (${en.model}, ${en.voice} ref34, seed 13; [whisper] uses ${en.whisperModel})`;
const MANDARIN_ON = `Mandarin: on (${zh.model}, ${zh.voice}; [whisper] uses ${zh.whisperVoice})`;
export const CANDIDATES = 6;

/** `echan voice help`; docs/cli.md is generated from it (pnpm docs:cli). */
export const VOICE_USAGE =
  'usage: echan voice on [--model M] [--device D] [--steps N] [--codec-decoder D] | off | status | stop | model [M] [--device D] [--steps N] [--codec-decoder D] | voice [name] | language [ja|en|zh] | english [on|off] | asr [qwen|cohere|off] | test [--harness H] "<text>" | make [--pick N] | import <audio> [options] | install [--version X.Y.Z] [--no-modify-path]';

/**
 * 16-bit mono PCM as a WAVE file.
 *
 * @param {Buffer} pcm
 * @param {number} rate
 */
export function wavFile(pcm, rate) {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + pcm.length, 4);
  head.write('WAVE', 8, 'ascii');
  head.write('fmt ', 12, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

/**
 * The `error.message` of a failed speech.cpp response body, or '' when the body is not that JSON
 * (or the response cannot be read).
 * @param {Response} res
 * @returns {Promise<string>}
 */
export async function engineErrorDetail(res) {
  try {
    const body = JSON.parse(await res.text());
    return typeof body?.error?.message === 'string' ? body.error.message : '';
  } catch {
    return '';
  }
}

/**
 * The engine requests for the candidate takes: the caption designs the voice
 * (voice "none"), seeds 1 to CANDIDATES. Irodori-TTS v5 reads `instructions`
 * as the way of speaking, so there the caption goes in `voice_caption`.
 *
 * @param {VoiceConfig} config
 */
export function candidateRequests(config) {
  if (config.engine === 'irodori') {
    const pdd = isPddModel(config.model);
    const steps =
      !pdd &&
      typeof config.irodori?.steps === 'number' &&
      Number.isFinite(config.irodori.steps) &&
      config.irodori.steps > 0
        ? { steps: config.irodori.steps }
        : {};
    const decoder =
      pdd && typeof config.irodori?.codecDecoder === 'string' && config.irodori.codecDecoder
        ? { codec_decoder: config.irodori.codecDecoder }
        : {};
    const caption = irodoriVersion(config.model) === 5 ? 'voice_caption' : 'instructions';
    return Array.from({ length: CANDIDATES }, (_, i) => ({
      input: config.make.line,
      [caption]: config.make.caption,
      voice: 'none',
      seed: i + 1,
      response_format: 'pcm',
      ...steps,
      ...decoder,
    }));
  }
  return Array.from({ length: CANDIDATES }, (_, i) => ({
    input: `[${config.make.caption}]${config.make.line}`,
    voice: 'none',
    seed: i + 1,
    response_format: 'pcm',
  }));
}

/** @param {VoiceConfig} config */
const candidatesDir = (config) => path.join(path.dirname(config.voiceFile), 'candidates');

/**
 * `speech voice` argv that turns the picked take into the voice file; the
 * transcript is the line we generated, so no ASR is needed.
 *
 * @param {VoiceConfig} config
 * @param {number} pick
 * @returns {[string, string[]]}
 */
export function pickArgs(config, pick) {
  if (!Number.isInteger(pick) || pick < 1 || pick > CANDIDATES) {
    throw new Error(`pick a take from 1 to ${CANDIDATES}`);
  }
  const wav = path.join(candidatesDir(config), `take-${pick}.wav`);
  if (config.engine === 'irodori') {
    return [config.speech, ['voice', config.model, wav, config.voiceFile]];
  }
  return [
    config.speech,
    ['voice', config.model, wav, '--transcript', config.make.line, config.voiceFile],
  ];
}

/**
 * Parse `voice.js import` arguments.
 *
 * @param {string[]} argv
 * @returns {{
 *   audioPath: string,
 *   transcript?: string,
 *   transcriptFile?: string,
 *   name: string,
 *   out?: string,
 *   lufs?: number,
 *   keepLoudness: boolean,
 *   use: boolean,
 * }}
 */
export function parseImportArgs(argv) {
  /** @type {string | undefined} */
  let audioPath;
  /** @type {string | undefined} */
  let transcript;
  /** @type {string | undefined} */
  let transcriptFile;
  /** @type {string | undefined} */
  let name;
  /** @type {string | undefined} */
  let out;
  /** @type {number | undefined} */
  let lufs;
  let keepLoudness = false;
  let use = false;
  let literal = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!literal && arg === '--') {
      literal = true;
    } else if (literal || !arg.startsWith('-')) {
      if (!audioPath) audioPath = arg;
      else throw new Error(`unexpected argument for import: ${arg}`);
    } else if (arg === '--transcript' && argv[i + 1] !== undefined) {
      transcript = argv[++i];
    } else if (arg === '--transcript-file' && argv[i + 1] !== undefined) {
      transcriptFile = argv[++i];
    } else if (arg === '--name' && argv[i + 1] !== undefined) {
      name = argv[++i];
    } else if (arg === '--out' && argv[i + 1] !== undefined) {
      out = argv[++i];
    } else if (arg === '--lufs' && argv[i + 1] !== undefined) {
      lufs = Number(argv[++i]);
      if (!Number.isFinite(lufs)) throw new Error('--lufs must be a number');
    } else if (arg === '--keep-loudness') {
      keepLoudness = true;
    } else if (arg === '--use') {
      use = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown option for import: ${arg}`);
    }
  }
  if (!audioPath) {
    throw new Error(
      'usage: voice.js import <audio-file> [--transcript "<text>" | --transcript-file <file>] [--name <voice>] [--out <file>] [--lufs N | --keep-loudness] [--use]'
    );
  }
  if (transcript !== undefined && transcriptFile !== undefined) {
    throw new Error('pass either --transcript or --transcript-file, not both');
  }
  if (lufs !== undefined && keepLoudness) {
    throw new Error('pass either --lufs or --keep-loudness, not both');
  }
  const stem = path
    .basename(audioPath, path.extname(audioPath))
    .normalize()
    .replace(/[^\p{L}\p{M}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  let resolvedName =
    name?.trim() ??
    Array.from(stem || 'custom')
      .slice(0, 80)
      .join('');
  while (out === undefined && Buffer.byteLength(`${resolvedName}.voice.gguf`) > 255) {
    if (name !== undefined) {
      throw new Error(
        `invalid voice name "${resolvedName}": the file name would exceed 255 bytes\nFix: pass a shorter --name`
      );
    }
    resolvedName = resolvedName.replace(/.$/u, '');
  }
  const preset = resolvedName.toLowerCase();
  if (Object.hasOwn(VOICE_PRESETS, preset)) {
    if (name !== undefined) {
      throw new Error(
        `invalid voice name "${resolvedName}": it matches the built-in preset "${preset}"\nFix: pass another --name (e.g. ${resolvedName}-custom)`
      );
    }
    resolvedName += '-custom';
  }
  if (RESERVED_NAME.test(resolvedName)) {
    throw new Error(
      `invalid voice name "${resolvedName}": it is a Windows reserved device name\nFix: pass another --name`
    );
  }
  if (!OWN_VOICE_NAME.test(resolvedName)) {
    throw new Error(`invalid voice name "${resolvedName}": use a folder-safe name (max 80)`);
  }
  return {
    audioPath,
    transcript,
    transcriptFile,
    name: resolvedName,
    out,
    lufs,
    keepLoudness,
    use,
  };
}

/**
 * `speech voice` argv to build a `.voice.gguf` from a user's own reference
 * recording. Drama-3-Japanese requires `--transcript`; Irodori-TTS encodes the
 * WAVE file alone and rejects `--transcript`.
 *
 * @param {VoiceConfig} config
 * @param {{ wavPath: string, transcript?: string, outPath: string, lufs?: number, keepLoudness?: boolean }} options
 * @returns {[string, string[]]}
 */
export function importArgs(
  config,
  { wavPath, transcript = '', outPath, lufs, keepLoudness = false }
) {
  const args = ['voice', config.model, wavPath];
  if (config.engine !== 'irodori') {
    const clean = transcript.trim();
    if (!clean) {
      throw new Error(
        'Drama-3-Japanese requires a non-empty transcript for the reference recording'
      );
    }
    args.push('--transcript', clean);
  }
  if (keepLoudness) args.push('--keep-loudness');
  else if (lufs !== undefined) args.push('--lufs', String(lufs));
  args.push(outPath);
  return [config.speech, args];
}

/**
 * Where `voice import` writes the voice file: `--out`, else `<name>.voice.gguf` in the user's
 * voices folder (`<dataDir>/models/voices/`).
 * @param {{ name: string, out?: string }} parsed
 * @param {string} [voices]
 */
export function importOutPath(parsed, voices = userVoicesDir()) {
  return path.resolve(parsed.out ?? path.join(voices, `${parsed.name}.voice.gguf`));
}

/**
 * Merge `{ voice, voiceFile }` into `tts` in `<dataDir>/config.json` without losing existing
 * settings. Paths inside `dir` (`src/voice/`) are saved as relative POSIX paths.
 *
 * @param {string} dir
 * @param {{ voice: string, voiceFile: string }} update
 * @param {{ fs?: Pick<typeof fs, 'readFileSync' | 'writeFileSync'>, configFile?: string }} [deps]
 * @returns {{ voice: string, voiceFile: string }}
 */
export function applyVoiceConfig(dir, update, deps = {}) {
  const configFile = deps.configFile ?? settingsPath();
  const rel = path.relative(dir, path.resolve(dir, update.voiceFile));
  const storedFile =
    rel && !rel.startsWith('..') && !path.isAbsolute(rel)
      ? rel.replaceAll('\\', '/')
      : update.voiceFile.replaceAll('\\', '/');
  updateVoiceTts(
    configFile,
    (current) => ({ ...current, voice: update.voice, voiceFile: storedFile }),
    deps.fs
  );
  return { voice: update.voice, voiceFile: storedFile };
}

/**
 * Parse model/device/steps flags shared by `voice.js on`, `voice.js model`, and
 * top-level `voice.js --model <name>`.
 *
 * @param {string[]} argv
 * @param {{ allowPositionalModel?: boolean }} [options]
 * @returns {{
 *   model?: string, device?: string, steps?: number | null, codecDecoder?: string | null
 * }}
 */
export function parseModelOptions(argv, options = {}) {
  /** @type {string | undefined} */
  let model;
  /** @type {string | undefined} */
  let device;
  /** @type {number | null | undefined} */
  let steps;
  /** @type {string | null | undefined} */
  let codecDecoder;

  /**
   * @param {string | undefined} val
   * @param {string} flag
   * @param {string} message
   */
  const checkValue = (val, flag, message) => {
    const trimmed = val?.trim();
    if (val === undefined || !trimmed || trimmed.startsWith('-')) throw new Error(message);
    if (/[\p{Cc}]/u.test(val)) throw new Error(`${flag} must not contain control characters`);
    return trimmed;
  };
  /**
   * @param {number} idx
   * @param {string} flag
   * @param {string} message
   */
  const takeValue = (idx, flag, message) => {
    return checkValue(argv[idx + 1], flag, message ?? `${flag} requires a value`);
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--model') {
      model = takeValue(
        i,
        '--model',
        '--model requires a preset name, catalog name, or .gguf path'
      );
      i += 1;
    } else if (arg.startsWith('--model=')) {
      model = checkValue(
        arg.slice('--model='.length),
        '--model',
        '--model requires a preset name, catalog name, or .gguf path'
      );
    } else if (arg === '--device') {
      device = takeValue(i, '--device', '--device requires a device name');
      i += 1;
    } else if (arg.startsWith('--device=')) {
      device = checkValue(
        arg.slice('--device='.length),
        '--device',
        '--device requires a device name'
      );
    } else if (arg === '--steps') {
      steps = parseStepsValue(
        takeValue(i, '--steps', '--steps requires a positive integer or "default"')
      );
      i += 1;
    } else if (arg.startsWith('--steps=')) {
      steps = parseStepsValue(arg.slice('--steps='.length));
    } else if (arg === '--codec-decoder') {
      codecDecoder = parseCodecDecoderValue(
        takeValue(i, '--codec-decoder', '--codec-decoder requires a decoder name or "default"')
      );
      i += 1;
    } else if (arg.startsWith('--codec-decoder=')) {
      codecDecoder = parseCodecDecoderValue(arg.slice('--codec-decoder='.length));
    } else if (arg.startsWith('-')) {
      throw new Error(
        `unknown option: ${arg} (expected --model <name>, --device <name>, --steps <N|default>, or --codec-decoder <name|default>)`
      );
    } else if (options.allowPositionalModel && model === undefined) {
      model = checkValue(
        arg,
        '--model',
        '--model requires a preset name, catalog name, or .gguf path'
      );
    } else {
      throw new Error(`unexpected argument: ${arg}`);
    }
  }
  if (model !== undefined && !model.trim()) {
    throw new Error('--model requires a preset name, catalog name, or .gguf path');
  }
  return { model, device, steps, codecDecoder };
}

/**
 * @param {string} raw
 * @returns {number | null}
 */
function parseStepsValue(raw) {
  if (raw === 'default' || raw === 'auto' || raw === 'null') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error('--steps must be a positive integer or "default"');
  }
  return n;
}

/**
 * @param {string} raw
 * @returns {string | null}
 */
function parseCodecDecoderValue(raw) {
  const value = raw.trim();
  if (value === 'default' || value === 'auto' || value === 'null') return null;
  if (!CODEC_DECODERS.includes(value)) {
    throw new Error(`--codec-decoder must be one of ${CODEC_DECODERS.join(', ')}, or "default"`);
  }
  return value;
}

/** Every built-in voice file: config.json drops these when the engine or voice changes. */
const DEFAULT_VOICE_FILES = new Set(
  Object.values(VOICE_PRESETS).flatMap((p) => [p.drama, p.irodori])
);

/**
 * Read `<configFile>` as an object (`{}` when it does not exist) using an injected `fs` mock.
 *
 * @param {string} configPath
 * @param {Pick<typeof fs, 'readFileSync'>} files
 * @returns {Record<string, any>}
 */
function readRawConfigMock(configPath, files) {
  try {
    const parsed = JSON.parse(String(files.readFileSync(configPath, 'utf8')));
    return isObject(parsed) ? parsed : {};
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') {
      throw error;
    }
    return {};
  }
}

/**
 * Atomically updates `tts` in `<dataDir>/config.json` (via `updateTtsConfig`), or through an
 * injected in-memory `fs` in unit tests.
 *
 * @param {string} configPath
 * @param {(currentTts: Record<string, any>) => Record<string, any>} updater
 * @param {Pick<typeof fs, 'readFileSync' | 'writeFileSync'>} [files]
 * @param {ActivationGuard} [guard]
 * @param {TtsEdit} [edit]
 * @returns {Record<string, any>}
 */
function updateVoiceTts(configPath, updater, files, guard, edit) {
  if (!files)
    return updateTtsConfig(
      configPath,
      (current) => {
        guard?.check();
        const next = updater(current);
        // Snapshot the edit under the same lock as the write, before probing the engine.
        if (edit) {
          if (current.port !== undefined && speechPort(current.port) === null)
            throw new Error(
              'Invalid tts.port. Set a port from 1 to 65535 before switching voices.'
            );
          edit.before = current;
          edit.after = next;
        }
        return next;
      },
      { afterSave: guard?.saved }
    );
  const raw = readRawConfigMock(configPath, files);
  const prevTts = isObject(raw.tts) ? raw.tts : {};
  const nextTts = updater({ ...prevTts });
  const next = { ...raw, tts: nextTts };
  files.writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`);
  return nextTts;
}

/**
 * Write a voice to `tts` in `<dataDir>/config.json` (`voice.js voice <name>`): a preset, or an own
 * voice whose file is `voices/<name>.voice.gguf` or `<name>.voice.gguf` in the voices folder
 * (`userVoicesDir`, `<dataDir>/models/voices/`). A preset drops a built-in, voices/, or
 * imported-voices `voiceFile` so
 * loadConfig picks the preset's file for the engine; a custom `voiceFile` elsewhere is kept (it
 * still wins) and reported.
 *
 * @param {string} dir
 * @param {string} name
 * @param {{
 *   fs?: Pick<typeof fs, 'readFileSync' | 'writeFileSync'> & Partial<Pick<typeof fs, 'existsSync'>>,
 *   configFile?: string, userVoicesDir?: string, codecOf?: (file: string) => string | null, edit?: TtsEdit
 * }} [deps]
 * @returns {{ voice: string, customVoiceFile: string | null }}
 */
export function applyVoicePreset(dir, name, deps = {}) {
  const files = deps.fs;
  const configPath = deps.configFile ?? settingsPath();
  const voice = name.trim().toLowerCase();
  if (!Object.hasOwn(VOICE_PRESETS, voice)) {
    const own = name.trim();
    const exists = files?.existsSync ?? fs.existsSync;
    if (OWN_VOICE_NAME.test(own)) {
      const voicesFile = path.join(dir, 'voices', `${own}.voice.gguf`);
      const library = path.join(deps.userVoicesDir ?? userVoicesDir(), `${own}.voice.gguf`);
      /** @type {{ file: string, stored: string }[]} */
      const candidates = [];
      if (exists(voicesFile)) {
        candidates.push({ file: voicesFile, stored: `voices/${own}.voice.gguf` });
      }
      if (library !== voicesFile && exists(library)) {
        candidates.push({ file: library, stored: library.replaceAll('\\', '/') });
      }
      if (candidates.length) {
        /** @type {any} */
        let raw;
        try {
          const text = files
            ? String(files.readFileSync(configPath, 'utf8'))
            : fs.readFileSync(configPath, 'utf8');
          raw = JSON.parse(text);
        } catch {
          raw = {};
        }
        const tts = isObject(raw) && isObject(raw.tts) ? raw.tts : {};
        const engine = detectEngine(
          typeof tts.model === 'string' ? tts.model : DEFAULTS.model,
          typeof tts.engine === 'string' ? tts.engine : undefined
        );
        const codecOf = deps.codecOf ?? voiceCodec;
        const match = candidates.find((c) => codecOf(c.file) === engine);
        if (!match) {
          const codec = codecOf(candidates[0].file);
          throw new Error(
            `voice "${own}" is for ${codec ?? 'another engine'}, not the current ${engine} engine\nFix: switch the engine/model first (echan voice model <preset>) or use a ${engine} voice file`
          );
        }
        updateVoiceTts(
          configPath,
          (cur) => ({ ...cur, voice: own, voiceFile: match.stored }),
          files,
          undefined,
          deps.edit
        );
        return { voice: own, customVoiceFile: null };
      }
    }
    throw new Error(
      `unknown voice "${name}" (presets: ${Object.keys(VOICE_PRESETS).join(', ')}, or a file in voices/ or models/voices/); for a voice of your own, run voice.js import or voice.js make`
    );
  }
  /** @type {string | null} */
  let customVoiceFile = null;
  const voicesDir = normPath(deps.userVoicesDir ?? userVoicesDir());
  /** @param {string} existing @returns {boolean} */
  const ownVoiceFile = (existing) =>
    DEFAULT_VOICE_FILES.has(existing) ||
    /^voices\/[^/]+$/.test(existing) ||
    normPath(path.dirname(path.resolve(dir, existing))) === voicesDir;
  updateVoiceTts(
    configPath,
    (cur) => {
      /** @type {Record<string, any>} */
      const next = { ...cur, voice };
      const existing =
        typeof next.voiceFile === 'string' ? next.voiceFile.replaceAll('\\', '/') : null;
      if (existing && ownVoiceFile(existing)) delete next.voiceFile;
      else if (existing) customVoiceFile = existing;
      return next;
    },
    files,
    undefined,
    deps.edit
  );
  return { voice, customVoiceFile };
}

/** `voice.js asr` choices: the take checker's ASR model, or false (off). */
const ASR_CHOICES = Object.freeze({
  qwen: {
    asr: 'qwen3-asr-0.6b',
    summary: 'Qwen3-ASR 0.6B (default, ~1.1 GiB, flags more cut endings)',
  },
  cohere: {
    asr: 'cohere-transcribe-2.0',
    summary: 'Cohere Transcribe 2.0 (~2.5 GiB, fewer false alarms, fills in cut endings)',
  },
  off: {
    asr: /** @type {false} */ (false),
    summary: 'no ASR check: takes play as soon as they are made',
  },
});

/**
 * Write the take checker to `tts` in `<dataDir>/config.json` (`voice.js asr <choice>`).
 * Only the listed choices and their model names are accepted: a mistyped
 * model would stop `speech serve` from loading. Other ASR models can still be
 * set as `tts.asr` in config.json.
 *
 * @param {string} _dir
 * @param {string} choice
 * @param {{ fs?: Pick<typeof fs, 'readFileSync' | 'writeFileSync'>, configFile?: string }} [deps]
 * @returns {{ asr: string | false }}
 */
export function applyAsrConfig(_dir, choice, deps = {}) {
  const key = choice.trim().toLowerCase();
  const found = Object.values(ASR_CHOICES).find((c) => c.asr === key);
  const asr = Object.hasOwn(ASR_CHOICES, key)
    ? ASR_CHOICES[/** @type {keyof typeof ASR_CHOICES} */ (key)].asr
    : found?.asr;
  if (asr === undefined) {
    throw new Error(
      `unknown checker "${choice}" (choices: ${Object.keys(ASR_CHOICES).join(', ')}); set another ASR model as "tts.asr" in config.json`
    );
  }
  const configPath = deps.configFile ?? settingsPath();
  updateVoiceTts(configPath, (cur) => ({ ...cur, asr }), deps.fs);
  return { asr };
}

/**
 * Format the checker choices for `voice.js asr`.
 *
 * @param {VoiceConfig} config
 * @returns {string[]}
 */
export function asrLines(config) {
  return [
    `checker: ${config.asr ?? 'off (takes play without the ASR check)'}`,
    'choices (pass to `voice.js asr <choice>`):',
    ...Object.entries(ASR_CHOICES).map(([key, info]) => `  ${key.padEnd(18)} ${info.summary}`),
  ];
}

/**
 * Format the voice preset list for `voice.js voice`, plus the own voice files under `voices/`
 * and the imported-voices folder when those folder paths are given.
 *
 * @param {VoiceConfig} config
 * @param {{
 *   voiceDir?: string, userVoicesDir?: string, readdir?: (dir: string) => string[],
 *   codecOf?: (file: string) => string | null
 * }} [deps]
 * @returns {string[]}
 */
export function voicePresetLines(config, deps = {}) {
  const voiceDir = deps.voiceDir ?? DIR;
  const active = config.voiceFile ? normPath(path.resolve(voiceDir, config.voiceFile)) : '';
  const lines = [
    `active: ${config.voice} (${config.engine}, ${config.voiceFile})`,
    'presets (pass to `voice.js voice <name>`):',
    ...Object.entries(VOICE_PRESETS).map(
      ([key, info]) =>
        `${
          key === config.voice &&
          (!active ||
            active ===
              normPath(
                path.resolve(voiceDir, info[/** @type {'drama' | 'irodori'} */ (config.engine)])
              ))
            ? '*'
            : ' '
        } ${key.padEnd(18)} ${info.summary}`
    ),
  ];
  if (!deps.voiceDir && !deps.userVoicesDir) return lines;
  /** @param {string} d @returns {string[]} */
  const readdir =
    deps.readdir ??
    ((d) => {
      try {
        return fs.readdirSync(d);
      } catch {
        return [];
      }
    });
  const presetFiles = new Set(
    Object.values(VOICE_PRESETS).flatMap((p) =>
      [p.drama, p.irodori].map((f) => path.basename(f).toLowerCase())
    )
  );
  const codecOf = deps.codecOf ?? voiceCodec;
  const seen = new Set(Object.keys(VOICE_PRESETS).map((name) => name.toLowerCase()));
  /** @type {string[]} */
  const own = [];
  /** @param {string} folder @param {string} where */
  const add = (folder, where) => {
    for (const file of readdir(folder).sort()) {
      if (!file.endsWith('.voice.gguf') || presetFiles.has(file.toLowerCase())) continue;
      const full = path.join(folder, file);
      if (codecOf(full) !== config.engine) continue;
      const name = file.slice(0, -'.voice.gguf'.length);
      const lower = name.toLowerCase();
      if (!OWN_VOICE_NAME.test(name) || seen.has(lower)) continue;
      seen.add(lower);
      const mark = normPath(full) === active ? '*' : ' ';
      own.push(`${mark} ${name.padEnd(18)} your voice (${where}/${file})`);
    }
  };
  if (deps.voiceDir) add(path.join(deps.voiceDir, 'voices'), 'voices');
  if (deps.userVoicesDir) add(deps.userVoicesDir, 'models/voices');
  if (own.length) lines.push('own voices (pass to `voice.js voice <name>`):', ...own);
  return lines;
}

/**
 * Merge a model preset (and optional `--device` / `--steps` / `--codec-decoder`) into `tts` in
 * `<dataDir>/config.json`
 * without losing unrelated user settings. Built-in default `voiceFile` values are
 * cleared when switching engines so `loadConfig` picks the matching codec default.
 *
 * @param {string} _dir
 * @param {{
 *   model?: string, device?: string, steps?: number | null, codecDecoder?: string | null
 * }} update
 * @param {{ fs?: Pick<typeof fs, 'readFileSync' | 'writeFileSync'>, configFile?: string, guard?:ActivationGuard, edit?:TtsEdit }} [deps]
 * @returns {{
 *   preset: string | null,
 *   model: string,
 *   engine: 'drama' | 'irodori',
 *   steps: number | null,
 *   codecDecoder: string | null,
 *   device: string | null,
 *   customVoiceFile: string | null,
 * }}
 */
export function applyModelConfig(_dir, update, deps = {}) {
  const configPath = deps.configFile ?? settingsPath();
  /** @type {{
   *   preset: string | null,
   *   model: string,
   *   engine: 'drama' | 'irodori',
   *   steps: number | null,
   *   codecDecoder: string | null,
   *   device: string | null,
   *   customVoiceFile: string | null,
   * }} */
  let result = {
    preset: null,
    model: DEFAULTS.model,
    engine: 'drama',
    steps: null,
    codecDecoder: null,
    device: null,
    customVoiceFile: null,
  };
  updateVoiceTts(
    configPath,
    (current) => {
      const next = { ...current };
      const resolved = resolveModelPreset(
        update.model ?? (typeof current.model === 'string' ? current.model : DEFAULTS.model)
      );
      const effectiveEngine =
        update.model !== undefined
          ? resolved.engine
          : detectEngine(
              resolved.model,
              typeof current.engine === 'string' ? current.engine : undefined
            );
      let customVoiceFile = null;

      if (update.model !== undefined) {
        next.model = resolved.model;
        delete next.engine;
        const existingVoiceFile =
          typeof next.voiceFile === 'string' ? next.voiceFile.replaceAll('\\', '/') : null;
        if (existingVoiceFile && DEFAULT_VOICE_FILES.has(existingVoiceFile)) {
          delete next.voiceFile;
        } else if (existingVoiceFile) {
          customVoiceFile = existingVoiceFile;
        }
      } else if (update.steps === null && resolved.preset && resolved.steps !== null) {
        // Expand saved preset names (e.g. "irodori-tts-16") so loadConfig does not
        // re-apply the preset's steps after `--steps default`.
        next.model = resolved.model;
      }

      const nextSteps =
        update.steps !== undefined
          ? update.steps
          : update.model !== undefined
            ? resolved.steps
            : next.irodori && Object.hasOwn(next.irodori, 'steps')
              ? next.irodori.steps
              : (resolved.steps ?? null);
      const savedCodecDecoder =
        next.irodori && Object.hasOwn(next.irodori, 'codecDecoder')
          ? next.irodori.codecDecoder
          : undefined;
      const nextCodecDecoder =
        update.codecDecoder !== undefined
          ? update.codecDecoder
          : update.model !== undefined
            ? resolved.codecDecoder
            : savedCodecDecoder === null ||
                (typeof savedCodecDecoder === 'string' &&
                  CODEC_DECODERS.includes(savedCodecDecoder))
              ? savedCodecDecoder
              : resolved.codecDecoder;
      const pdd = effectiveEngine === 'irodori' && isPddModel(resolved.model);
      if (pdd && typeof update.steps === 'number') {
        throw new Error(
          `${path.basename(resolved.model)} does not take steps\nFix: leave out --steps (the PDD models run their distilled 4 or 2 steps)`
        );
      }
      if (!pdd && update.codecDecoder) {
        throw new Error(
          `model "${path.basename(resolved.model)}" does not take a codec decoder\nFix: --codec-decoder applies to the irodori-tts-v5-pdd4 and irodori-tts-v5-pdd2 presets only`
        );
      }

      if (
        update.steps !== undefined ||
        update.model !== undefined ||
        update.codecDecoder !== undefined
      ) {
        const nextIrodori =
          next.irodori && typeof next.irodori === 'object' ? { ...next.irodori } : {};
        const savedModelPreset = Object.hasOwn(MODEL_PRESETS, resolved.model.toLowerCase())
          ? MODEL_PRESETS[/** @type {keyof typeof MODEL_PRESETS} */ (resolved.model.toLowerCase())]
          : null;
        if (effectiveEngine === 'irodori' && !pdd && nextSteps !== null) {
          nextIrodori.steps = nextSteps;
        } else if (
          effectiveEngine === 'irodori' &&
          !pdd &&
          nextSteps === null &&
          savedModelPreset?.steps !== null &&
          savedModelPreset?.steps !== undefined
        ) {
          nextIrodori.steps = null;
        } else {
          delete nextIrodori.steps;
        }
        if (effectiveEngine === 'irodori' && pdd && nextCodecDecoder) {
          nextIrodori.codecDecoder = nextCodecDecoder;
        } else if (effectiveEngine === 'irodori' && pdd && savedModelPreset?.codecDecoder) {
          // Keep `null` so loadConfig does not re-apply the preset's decoder.
          nextIrodori.codecDecoder = null;
        } else {
          delete nextIrodori.codecDecoder;
        }
        if (Object.keys(nextIrodori).length > 0) next.irodori = nextIrodori;
        else delete next.irodori;
      }

      if (update.device !== undefined) {
        const dev = update.device.trim();
        if (!dev || dev === 'auto' || dev === 'default') delete next.device;
        else next.device = dev;
      }

      result = {
        preset: resolved.preset,
        model: resolved.model,
        engine: effectiveEngine,
        steps: effectiveEngine === 'irodori' && !pdd ? nextSteps : null,
        codecDecoder: effectiveEngine === 'irodori' && pdd ? nextCodecDecoder : null,
        device: typeof next.device === 'string' ? next.device : null,
        customVoiceFile,
      };
      return next;
    },
    deps.fs,
    deps.guard,
    deps.edit
  );
  return result;
}

/**
 * Format the preset table for `voice.js model`.
 *
 * @param {VoiceConfig} config
 * @returns {string[]}
 */
export function modelPresetLines(config) {
  const active = [
    path.basename(config.model),
    config.engine,
    ...(config.engine === 'irodori' &&
    !isPddModel(config.model) &&
    typeof config.irodori?.steps === 'number' &&
    config.irodori.steps > 0
      ? [`steps=${config.irodori.steps}`]
      : []),
    ...(config.engine === 'irodori' &&
    isPddModel(config.model) &&
    typeof config.irodori?.codecDecoder === 'string' &&
    config.irodori.codecDecoder
      ? [`decoder=${config.irodori.codecDecoder}`]
      : []),
    ...(config.device ? [`device=${config.device}`] : []),
  ].join(', ');
  const rows = Object.entries(MODEL_PRESETS)
    .filter(([key]) => key !== 'drama')
    .map(([key, info]) => `  ${key.padEnd(20)} ${info.summary}`);
  return [
    `active: ${active}`,
    'presets (pass to `voice.js model <name>` or `voice.js on --model <name>`):',
    ...rows,
    `  ${'<catalog|path>'.padEnd(20)} Any \`speech models\` name (e.g. irodori-tts-mf:q8_0) or .gguf path`,
  ];
}

/**
 * Runs [fn] while holding `<stateDir>/engine.lock`, so engine commands (on, off, model, voice,
 * asr) run one at a time: the daemon's `on` during a tray switch waits for the restart, then
 * finds the engine up instead of starting a second one. A lock older than [staleMs] is left from
 * a crash and taken over.
 * @template T
 * @param {string} stateDir @param {() => Promise<T>} fn
 * @param {{ pollMs?: number, staleMs?: number }} [options]
 * @returns {Promise<T>}
 */
export function withEngineLock(stateDir, fn, options) {
  // Replacement and rollback can each wait three minutes for startup, plus shutdown.
  return withFileLock(path.join(stateDir, 'engine.lock'), fn, { staleMs: 10 * 60_000, ...options });
}

/* c8 ignore start -- CLI entry point: real processes, network, and audio; exercised by hand (plan steps 5 and 7) */
/** True when the OpenAI-style server at `baseUrl` answers /v1/models. @param {string} baseUrl */
async function serverUp(baseUrl) {
  try {
    const res = await fetch(new URL('/v1/models', baseUrl), { signal: AbortSignal.timeout(300) });
    return res.ok;
  } catch {
    return false;
  }
}

/** @param {number} port */
export function engineUp(port) {
  return serverUp(`http://127.0.0.1:${port}`);
}

/** @param {string} name @param {number} pid */
function writePid(name, pid) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const started = name === 'server.pid' ? processIdentity(pid)?.started : undefined;
  fs.writeFileSync(path.join(STATE_DIR, name), JSON.stringify({ pid, started }));
}

/** What startEngine and reloadEngine need, for the engine on `config.port`. @param {VoiceConfig} config */
const engineDeps = (config) => ({
  up: () => engineUp(config.port),
  /** @type {Parameters<typeof startEngine>[1]['spawn']} */
  spawn: (cmd, args, options) => spawnChild(cmd, args, options),
  writePid,
  exists: (/** @type {string} */ f) => fs.existsSync(f),
});

const ENGINE_DOWN = 'engine is down: run voice.js on to start it';

/** @param {number} pid @param {number} [port] */
function processIdentity(pid, port) {
  const windows = process.platform === 'win32';
  const result = windows
    ? spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);' +
            (port
              ? `if (!(Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -LocalPort ${port} -OwningProcess ${pid} -ErrorAction SilentlyContinue)) {exit 1};`
              : '') +
            `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds(); $p.CommandLine }`,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 8000 }
      )
    : spawnSync('ps', ['-ww', '-p', String(pid), '-o', 'lstart=', '-o', 'command='], {
        encoding: 'utf8',
        timeout: 5000,
        env: { ...process.env, LC_ALL: 'C' },
      });
  if (result.status !== 0 || !result.stdout.trim()) return null;
  const line = result.stdout.trim();
  const cut = windows ? line.indexOf('\n') : 24;
  const started = windows ? Number(line.slice(0, cut)) : Date.parse(line.slice(0, cut));
  if (!(started > 0)) return null;
  return { started: String(started), command: line.slice(cut).trim() };
}

/** Restrict the lookup to the local listening socket and the recorded PID.
 * @param {number} pid @param {number} port
 */
function ownsListener(pid, port) {
  if (process.platform === 'win32') return true; // Checked in the same PowerShell query.
  if (process.platform === 'linux') {
    const address = '0100007F:' + port.toString(16).toUpperCase().padStart(4, '0');
    const socket = fs
      .readFileSync('/proc/self/net/tcp', 'utf8')
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .find((fields) => fields[1] === address && fields[3] === '0A');
    if (!socket?.[9]) return false;
    const fd = '/proc/' + pid + '/fd';
    return fs.readdirSync(fd).some((name) => {
      try {
        return fs.readlinkSync(path.join(fd, name)) === 'socket:[' + socket[9] + ']';
      } catch {
        return false;
      }
    });
  }
  const probe = spawnSync(
    'lsof',
    ['-nP', '-a', '-p', String(pid), '-iTCP@127.0.0.1:' + port, '-sTCP:LISTEN', '-Fp'],
    { encoding: 'utf8', timeout: 5000 }
  );
  return probe.status === 0 && lsofHasPid(probe.stdout, pid);
}

/** @param {string} stateDir @param {string} speech @param {number} configuredPort */
function speechServerPid(stateDir, speech, configuredPort) {
  try {
    const file = path.join(stateDir, 'server.pid');
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    const { pid } = record;
    const port = speechPort(configuredPort);
    if (!Number.isSafeInteger(pid) || pid <= 0 || port === null) return null;
    const identity = processIdentity(pid, port);
    if (
      !identity ||
      !matchesSpeechServer(identity.command, speech, port) ||
      !ownsListener(pid, port)
    )
      return null;
    // Legacy records predate start stamps. A newer process cannot have written that PID file.
    const matches =
      'started' in record
        ? sameSpeechProcess(record.started, identity.started)
        : Number(identity.started) <= fs.statSync(file).mtimeMs;
    return matches ? Number(pid) : null;
  } catch {
    return null;
  }
}

/** A slow HTTP response still means a listener is occupying the port.
 * @param {number} port
 */
async function engineListening(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const done = (/** @type {boolean} */ busy) => {
      socket.destroy();
      resolve(busy);
    };
    socket.setTimeout(2000, () => done(true));
    socket.once('connect', () => done(true));
    socket.once('error', (err) =>
      done(/** @type {NodeJS.ErrnoException} */ (err).code !== 'ECONNREFUSED')
    );
  });
}

/** Reloads a running engine and reports the result. @param {VoiceConfig} config */
async function reloadRunningEngine(config) {
  const ownershipError = () =>
    new Error(
      `Missing or stale server.pid for the running speech engine on port ${config.port}. Stop it from the installation that started it, then retry.`
    );
  if (!fs.existsSync(path.join(STATE_DIR, 'server.pid'))) throw ownershipError();
  const result = await reloadEngine(config, STATE_DIR, {
    ...engineDeps(config),
    listening: () => engineListening(config.port),
    claim: claimGeneration,
    stop: ownedStop(() => {
      const owner = speechServerPid(STATE_DIR, config.speech, config.port);
      if (!owner) throw ownershipError();
      return owner;
    }),
  });
  if (!result.ok) throw new Error(result.message);
  console.log(result.message);
}

/**
 * After a config change, reload a running engine if needed and report if it is down.
 *
 * @param {VoiceConfig} config
 * @param {boolean} changed
 */
async function reloadIfUp(config, changed) {
  if (!(await engineUp(config.port))) console.log(ENGINE_DOWN);
  else if (changed) await reloadRunningEngine(config);
}

/** False, after saying so on stderr, when the engine is down. @param {VoiceConfig} config */
async function requireEngine(config) {
  if (await engineUp(config.port)) return true;
  console.error('engine is down: run voice.js on');
  return false;
}

/**
 * Print the model `applyModelConfig` chose, after `label`, and a note on a kept custom voice file.
 *
 * @param {string} label
 * @param {ReturnType<typeof applyModelConfig>} applied
 */
function printModel(label, applied) {
  const meta = [
    applied.preset ? `${applied.preset} (${applied.model})` : applied.model,
    applied.engine,
    ...(applied.steps ? [`steps=${applied.steps}`] : []),
    ...(applied.codecDecoder ? [`decoder=${applied.codecDecoder}`] : []),
    ...(applied.device ? [`device=${applied.device}`] : []),
  ].join(', ');
  console.log(`${label}: ${meta}`);
  if (applied.customVoiceFile) {
    console.log(
      `note: keeping custom voiceFile "${applied.customVoiceFile}" — ensure its codec matches ${applied.engine} (or run voice.js import)`
    );
  }
}

/** True when the engine must restart to serve `next`. @param {VoiceConfig} prev @param {VoiceConfig} next */
const modelChanged = (prev, next) =>
  prev.model !== next.model ||
  prev.engine !== next.engine ||
  prev.device !== next.device ||
  prev.voiceFile !== next.voiceFile;

/**
 * Revert the settings changed by a failed engine switch, retaining concurrent edits.
 * @param {string} file
 * @param {Record<string, any>} previous
 * @param {Record<string, any>} saved
 */
function restoreTts(file, previous, saved) {
  updateTtsConfig(file, (current) => {
    for (const key of new Set([...Object.keys(previous), ...Object.keys(saved)])) {
      if (
        key === 'irodori' &&
        isObject(current[key]) &&
        !isDeepStrictEqual(current[key], saved[key])
      ) {
        const options = { ...current[key] };
        for (const option of ['steps', 'codecDecoder']) {
          if (!isDeepStrictEqual(options[option], saved[key]?.[option])) continue;
          if (Object.hasOwn(previous[key] ?? {}, option)) options[option] = previous[key][option];
          else delete options[option];
        }
        current[key] = options;
        continue;
      }
      if (!isDeepStrictEqual(current[key], saved[key])) continue;
      if (Object.hasOwn(previous, key)) current[key] = previous[key];
      else delete current[key];
    }
    return current;
  });
}

/**
 * Keep the saved selection in sync with the running engine on failed model and voice switches.
 * @param {VoiceConfig} config
 * @param {VoiceConfig} prev
 * @param {string} configFile
 * @param {TtsEdit} edit
 */
async function reloadOrRestore(config, prev, configFile, edit) {
  try {
    await reloadRunningEngine(config);
  } catch (error) {
    restoreTts(configFile, edit.before, edit.after);
    if (await engineListening(prev.port)) throw error;
    const restored = await startEngine(prev, engineDeps(prev));
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${message}\nPrevious model: ${restored.message}`, { cause: error });
  }
}

/**
 * Change the configured model and reload a running engine, restoring its settings on failure.
 * @param {VoiceConfig} prev
 * @param {ReturnType<typeof parseModelOptions>} opts
 * @param {string} configFile
 * @param {'model' | 'on'} command
 * @param {ActivationGuard} [guard]
 */
async function changeModel(prev, opts, configFile, command, guard) {
  const model = opts.model === undefined ? prev.model : resolveModelPreset(opts.model).model;
  if (isPddModel(model)) {
    const version = spawnSync(prev.speech, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    const match = /\bspeech\.cpp\s+(\d+)\.(\d+)/i.exec(`${version.stdout}\n${version.stderr}`);
    if (match && Number(match[1]) === 0 && Number(match[2]) < 19) {
      throw new Error('PDD models require speech.cpp 0.19.0 or later\nFix: run speech update');
    }
  }
  const edit = { before: {}, after: {} };
  const applied = applyModelConfig(DIR, opts, { configFile, guard, edit });
  const config = loadConfig(configFile, { voiceDir: DIR });
  printModel(command === 'model' ? 'config.json updated' : 'model', applied);
  const changed = modelChanged(prev, config);
  const running =
    (changed || command === 'model') &&
    ((await engineUp(config.port)) || (await engineListening(config.port)));
  if (!changed || !running) {
    if (command === 'model') {
      console.log(
        running ? `engine already running with ${path.basename(config.model)}` : ENGINE_DOWN
      );
    }
    return { config, reloaded: false };
  }
  await reloadOrRestore(config, prev, configFile, edit);
  return { config, reloaded: true };
}

/**
 * Write a job file and run say.js in the foreground.
 *
 * @param {string[]} requests
 * @param {string} generation cancel this preview if a stop arrives during startup
 * @param {string} reply the text as given, for the spoken version of a long one
 * @param {string} [harness]
 */
function sayNow(requests, generation, reply, harness = 'claude') {
  const job = path.join(os.tmpdir(), `kyoten-voice-${crypto.randomUUID()}.json`);
  fs.writeFileSync(job, JSON.stringify({ requests, generation, reply, harness }), {
    mode: 0o600,
  });
  return (
    spawnSync(process.execPath, [path.join(HERE, 'say.js'), job], {
      stdio: 'inherit',
      windowsHide: true,
    }).status ?? 1
  );
}

/**
 * Transcribe a WAV file with the running engine's ASR model (`qwen3-asr-0.6b`).
 *
 * @param {number} port
 * @param {string} wavPath
 * @returns {Promise<string | null>}
 */
async function transcribeWavFile(port, wavPath) {
  const form = new FormData();
  form.append(
    'file',
    new Blob([fs.readFileSync(wavPath)], { type: 'audio/wav' }),
    path.basename(wavPath)
  );
  form.append('language', 'ja');
  const res = await fetch(`http://127.0.0.1:${port}/v1/audio/transcriptions`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) return null;
  const body = /** @type {{ text?: unknown }} */ (await res.json());
  return typeof body.text === 'string' && body.text.trim() ? body.text.trim() : null;
}

/**
 * Ensure an audio file is 16-bit mono WAV at `sampleRate` Hz (converting via ffmpeg if needed).
 *
 * @param {string} inputPath
 * @param {number} [sampleRate]
 * @returns {{ wavPath: string, cleanup: () => void }}
 */
function ensureWav(inputPath, sampleRate = 44100) {
  if (path.extname(inputPath).toLowerCase() === '.wav') {
    return { wavPath: inputPath, cleanup: () => {} };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kyoten-voice-import-'));
  const wavPath = path.join(tmpDir, 'sample.wav');
  const res = spawnSync(
    'ffmpeg',
    [
      '-loglevel',
      'error',
      '-y',
      '-i',
      inputPath,
      '-ac',
      '1',
      '-ar',
      String(sampleRate),
      '-c:a',
      'pcm_s16le',
      wavPath,
    ],
    { stdio: 'inherit', windowsHide: true }
  );
  if (res.error || res.status !== 0) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error(
      `failed to convert ${inputPath} to WAV with ffmpeg.\nFix: install ffmpeg (or pass a 16-bit mono ${sampleRate} Hz .wav directly)`
    );
  }
  return {
    wavPath,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

/**
 * Keep ownership of newly spawned services until the language and voice flag
 * are committed. Never stop a pre-existing Japanese engine on cancellation.
 * @param {string[]} args @param {ActivationGuard} guard @param {()=>void} commit
 * @param {AbortSignal} [signal]
 * @param {(argv:string[], own:(child:SpawnedChild)=>void, guard:ActivationGuard)=>Promise<number>} [start]
 * @param {string} [stateDir]
 */
export function activatePrepared(args, guard, commit, signal, start = main, stateDir = STATE_DIR) {
  return withEngineLock(stateDir, async () => {
    const children = new Set(/** @type {SpawnedChild[]} */ ([]));
    const cancel = () => {
      for (const child of children) child.kill?.('SIGKILL');
      children.clear();
    };
    signal?.throwIfAborted();
    guard.check();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const code = await start(
        ['on', ...args],
        (child) => {
          children.add(child);
          child.once?.('exit', () => children.delete(child));
          signal?.throwIfAborted();
        },
        guard
      );
      signal?.throwIfAborted();
      if (code === 0) {
        commit();
        children.clear();
      }
      return code;
    } finally {
      signal?.removeEventListener('abort', cancel);
      cancel();
    }
  });
}

/** @param {string[]} [argv] @param {(child:SpawnedChild)=>void} [own] @param {ActivationGuard} [guard] */
async function main(argv = process.argv.slice(2), own, guard) {
  let [command, ...rest] = argv;
  if (command && (command === '--model' || command.startsWith('--model='))) {
    command = 'model';
    rest = argv;
  }
  const configFile = settingsPath();
  await migrateLegacyConfigSafely(configFile, {
    legacyVoiceFile: path.join(DIR, 'config.json'),
    stateFile: statePath(),
  });
  let config = loadConfig(configFile, { voiceDir: DIR });
  if (command === 'english') {
    const [mode] = rest;
    if (rest.length && (rest.length !== 1 || (mode !== 'on' && mode !== 'off'))) {
      throw new Error('usage: echan voice english [on|off]');
    }
    const { python, cache } = kittenPaths();
    if (mode === 'on') {
      // Finish the optional model download outside the per-take timeout.
      const [bin, ...args] = workerCommand(config.speech, false);
      const ready = spawnSync(bin, [...args, '--prepare'], {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'inherit'],
        timeout: 600000,
      });
      if (ready.status !== 0)
        throw new Error(
          'KittenTTS 2 setup failed (' +
            python +
            ').\nFix: install the optional English runtime as described in docs/voice.md.'
        );
    }
    if (mode)
      updateTtsConfig(configFile, (tts) => {
        delete tts.english;
        return { ...tts, language: mode === 'on' ? 'en' : tts.language === 'zh' ? 'zh' : 'ja' };
      });
    console.log((mode ? mode === 'on' : config.language === 'en') ? ENGLISH_ON : 'English: off');
    console.log('Python: ' + python + '\nCache: ' + cache);
    return 0;
  }
  if (command === 'model') {
    const opts = parseModelOptions(rest, { allowPositionalModel: true });
    if (
      opts.model === undefined &&
      opts.device === undefined &&
      opts.steps === undefined &&
      opts.codecDecoder === undefined
    ) {
      console.log(modelPresetLines(config).join('\n'));
      return 0;
    }
    await changeModel(config, opts, configFile, 'model');
    return 0;
  }
  if (command === 'voice') {
    if (rest.length === 0) {
      console.log(
        voicePresetLines(config, { voiceDir: DIR, userVoicesDir: userVoicesDir() }).join('\n')
      );
      return 0;
    }
    const prev = config;
    const edit = { before: {}, after: {} };
    const applied = applyVoicePreset(DIR, rest.join(' '), { configFile, edit });
    config = loadConfig(configFile, { voiceDir: DIR });
    console.log(`config.json updated: voice="${applied.voice}" (${config.voiceFile})`);
    if (applied.customVoiceFile) {
      console.log(
        `note: your voiceFile "${applied.customVoiceFile}" still wins: remove it from config.json to use the ${applied.voice} file`
      );
    }
    if (!(await engineUp(config.port)) && !(await engineListening(config.port)))
      console.log(ENGINE_DOWN);
    else if (prev.voice !== config.voice || prev.voiceFile !== config.voiceFile)
      await reloadOrRestore(config, prev, configFile, edit);
    return 0;
  }
  if (command === 'asr') {
    if (rest.length === 0) {
      console.log(asrLines(config).join('\n'));
      return 0;
    }
    const prev = config;
    const applied = applyAsrConfig(DIR, rest.join(' '), { configFile });
    config = loadConfig(configFile, { voiceDir: DIR });
    console.log(`config.json updated: asr=${JSON.stringify(applied.asr)}`);
    await reloadIfUp(config, prev.asr !== config.asr);
    return 0;
  }
  if (command === 'on') {
    const opts = parseModelOptions(rest);
    let reloaded = false;
    let failed = false;
    if (
      opts.model !== undefined ||
      opts.device !== undefined ||
      opts.steps !== undefined ||
      opts.codecDecoder !== undefined
    ) {
      ({ config, reloaded } = await changeModel(config, opts, configFile, 'on', guard));
    }
    const services = engineDeps(config);
    if (own) {
      const spawn = services.spawn;
      services.spawn = (cmd, args, opts) => {
        const child = spawn(cmd, args, opts);
        own(child);
        return child;
      };
    }
    if (!reloaded) {
      const started = await startEngine(config, services);
      console.log(started.message);
      if (!started.ok) failed = true;
    }
    if (config.style?.tagger === 'local' && loadRawConfig(configFile).control !== true) {
      const started = await startLocalTagger(config, {
        ...services,
        up: () => serverUp(config.tagger.local.url),
      });
      console.log(started.message);
      if (!started.ok) failed = true;
    }
    return failed ? 1 : 0;
  }
  if (command === 'off') {
    const stop = ownedStop(() => speechServerPid(STATE_DIR, config.speech, config.port));
    if (
      await stopEngineAndWait(config, STATE_DIR, {
        stop: (dir) => stopEngine(dir, { claim: claimGeneration, stop }),
        up: () => engineListening(config.port),
      })
    ) {
      console.log('engine and playback stopped');
      return 0;
    }
    console.error(
      `the engine still answers on port ${config.port} after stopping it (its server.pid is missing or stale).\n` +
        'Fix: stop the leftover speech process yourself (Task Manager, Activity Monitor, or pkill), then check: node cli/echan.js voice status'
    );
    return 1;
  }
  if (command === 'stop') {
    claimGeneration(STATE_DIR);
    stopRecorded(path.join(STATE_DIR, 'say.pid'), {
      say: ['say.js'],
      player: ['ffplay'],
    });
    return 0;
  }
  if (command === 'status') {
    const key =
      config.language === 'ja' &&
      (config.style?.tagger === 'jev' || config.style?.tagger === undefined)
        ? readJevKey()
        : null;
    const lines = statusLines(config, {
      up: await engineUp(config.port),
      key,
      voiceFile: fs.existsSync(config.voiceFile),
    });
    if (config.language === 'en') {
      const { python, cache } = kittenPaths();
      if ((path.isAbsolute(python) && !fs.existsSync(python)) || !fs.existsSync(cache)) {
        lines.push(
          "Setup needed: run 'echan voice setup en' or check Kitten Python and cache with 'voice english'. See docs/voice.md."
        );
      }
    } else if (config.language === 'zh') {
      const [server, , model, , projector] = voxCommand();
      if (
        (path.isAbsolute(server) && !fs.existsSync(server)) ||
        !fs.existsSync(model) ||
        !fs.existsSync(projector)
      ) {
        lines.push(
          "Setup needed: run 'echan voice setup zh' or check ECHAN_VOX_SERVER and ECHAN_VOX_DIR. See docs/voice.md."
        );
      }
    }
    console.log(lines.join('\n'));
    return 0;
  }
  if (command === 'test') {
    let harness = 'claude';
    const textArgs = [...rest];
    if (textArgs[0] === '--harness' && textArgs[1]) {
      harness = textArgs[1];
      textArgs.splice(0, 2);
    }
    const text = textArgs.join(' ');
    const requests = toSpeech(text, config);
    if (requests.length === 0) {
      console.error(
        config.language !== 'ja'
          ? 'nothing to speak'
          : 'nothing to speak (empty, or under 20% Japanese)'
      );
      return 1;
    }
    const generation = claimGeneration(STATE_DIR);
    if (!(await requireEngine(config))) return 1;
    return sayNow(requests, generation, text, harness);
  }
  if (command === 'import') {
    const parsed = parseImportArgs(rest);
    const audioPath = path.resolve(parsed.audioPath);
    if (!fs.existsSync(audioPath)) {
      console.error(`audio file not found: ${audioPath}`);
      return 1;
    }
    const outPath = importOutPath(parsed);
    const folder = path.dirname(outPath);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const collision = `voice "${parsed.name}" already exists\nFix: rename the sample or pass a different --name`;
    if (parsed.out === undefined) {
      const key = path.basename(outPath).normalize().toLowerCase();
      if (fs.readdirSync(folder).some((file) => file.normalize().toLowerCase() === key)) {
        throw new Error(collision);
      }
    }
    const { wavPath, cleanup } = ensureWav(audioPath, config.engine === 'irodori' ? 48000 : 44100);
    let stage;
    let keepStage = false;
    try {
      let transcript = '';
      if (config.engine !== 'irodori') {
        transcript =
          parsed.transcript ??
          (parsed.transcriptFile
            ? fs.readFileSync(path.resolve(parsed.transcriptFile), 'utf8').trim()
            : '');
        if (!transcript) {
          if (!(await engineUp(config.port))) {
            console.error(
              'no --transcript given and engine is down.\nFix: pass --transcript "<exact Japanese words>" (or --transcript-file <file>), or run voice.js on to auto-transcribe with Qwen3-ASR'
            );
            return 1;
          }
          transcript = (await transcribeWavFile(config.port, wavPath)) ?? '';
          if (!transcript) {
            console.error(
              'auto-transcription returned no text.\nFix: pass --transcript "<exact Japanese words>" manually'
            );
            return 1;
          }
          console.log(`auto-transcribed: ${transcript}`);
        }
      }
      stage = fs.mkdtempSync(path.join(folder, '.echan-voice-'));
      const encoded = path.join(stage, 'encoded.voice.gguf');
      const [cmd, args] = importArgs(config, {
        wavPath,
        transcript,
        outPath: encoded,
        lufs: parsed.lufs,
        keepLoudness: parsed.keepLoudness,
      });
      const res = spawnSync(cmd, args, { stdio: 'inherit', windowsHide: true });
      if (res.error) {
        throw new Error(
          `could not run ${cmd}: ${res.error.message}\nFix: install speech.cpp or fix "speech" in config.json (docs/voice.md)`
        );
      }
      const status = res.status ?? 1;
      if (status !== 0) return status;
      const backup =
        parsed.out !== undefined && parsed.use && fs.lstatSync(outPath, { throwIfNoEntry: false })
          ? path.join(stage, 'previous.voice.gguf')
          : null;
      if (backup) fs.cpSync(outPath, backup, { verbatimSymlinks: true });
      if (parsed.out === undefined) {
        try {
          fs.copyFileSync(encoded, outPath, fs.constants.COPYFILE_EXCL);
        } catch (error) {
          if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EEXIST')
            throw new Error(collision, { cause: error });
          throw error;
        }
      } else fs.renameSync(encoded, outPath);
      if (parsed.use) {
        const previous = loadRawConfig(configFile).tts ?? {};
        let saved;
        let reloading = false;
        try {
          const applied = applyVoiceConfig(
            DIR,
            { voice: parsed.name, voiceFile: outPath },
            { configFile }
          );
          saved = loadRawConfig(configFile).tts ?? {};
          const next = loadConfig(configFile, { voiceDir: DIR });
          reloading = true;
          // The file was just written, so reload even if the voice name and file path are unchanged.
          await reloadIfUp(next, true);
          console.log(`voice file created: ${outPath}`);
          console.log(
            `config.json updated: voice="${applied.voice}", voiceFile="${applied.voiceFile}"`
          );
        } catch (error) {
          try {
            if (backup) fs.renameSync(backup, outPath);
            else fs.rmSync(outPath, { force: true });
          } catch (rollback) {
            keepStage = Boolean(backup);
            console.error(
              `Could not restore voice file: ${/** @type {Error} */ (rollback).message}`
            );
            if (backup) console.error(`Previous voice backup: ${backup}`);
          }
          if (saved) restoreTts(configFile, previous, saved);
          if (reloading) {
            const restored = await startEngine(config, engineDeps(config));
            console.log(`Previous voice: ${restored.message}`);
          }
          throw error;
        }
      } else {
        console.log(`voice file created: ${outPath}`);
        const rel = path.relative(DIR, outPath);
        const shown =
          rel && !rel.startsWith('..') && !path.isAbsolute(rel)
            ? rel.replaceAll('\\', '/')
            : outPath.replaceAll('\\', '/');
        console.log(
          `to activate, add to config.json (or re-run with --use):\n  "voice": "${parsed.name}",\n  "voiceFile": "${shown}"\nthen reload: node voice.js off && node voice.js on`
        );
      }
      return 0;
    } finally {
      if (stage && !keepStage) fs.rmSync(stage, { recursive: true, force: true });
      cleanup();
    }
  }
  if (command === 'make') {
    if (rest[0] === '--pick') {
      const [cmd, args] = pickArgs(config, Number(rest[1]));
      fs.mkdirSync(path.dirname(config.voiceFile), { recursive: true });
      const res = spawnSync(cmd, args, { stdio: 'inherit', windowsHide: true });
      if (res.error) {
        throw new Error(
          `could not run ${cmd}: ${res.error.message}\nFix: install speech.cpp or fix "speech" in config.json (docs/voice.md)`
        );
      }
      const status = res.status ?? 1;
      if (status === 0) {
        console.log(`voice file: ${config.voiceFile}\nreload it: voice.js off && voice.js on`);
      }
      return status;
    }
    if (!(await requireEngine(config))) return 1;
    const dir = candidatesDir(config);
    fs.mkdirSync(dir, { recursive: true });
    for (const body of candidateRequests(config)) {
      const res = await fetch(`http://127.0.0.1:${config.port}/v1/audio/speech`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const detail = await engineErrorDetail(res);
        throw new Error(`engine HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
      }
      const fallbackRate = config.engine === 'irodori' ? 48000 : 44100;
      const rate = Number(res.headers.get('x-sample-rate')) || fallbackRate;
      const pcm = Buffer.from(await res.arrayBuffer());
      const file = path.join(dir, `take-${body.seed}.wav`);
      fs.writeFileSync(file, wavFile(pcm, rate));
      console.log(`${file}  ${(pcm.length / 2 / rate).toFixed(1)} s`);
    }
    console.log(`listen to the takes, then: voice.js make --pick <1-${CANDIDATES}>`);
    return 0;
  }
  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(VOICE_USAGE);
    return 0;
  }
  console.error(VOICE_USAGE);
  return 1;
}

/** Commands that start, stop, or restart the engine: one at a time (withEngineLock). */
const ENGINE_COMMANDS = new Set(['on', 'off', 'model', 'voice', 'asr', 'import', '--model']);

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = (process.argv[2] ?? '').split('=')[0];
  (ENGINE_COMMANDS.has(command) ? withEngineLock(STATE_DIR, main) : main()).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`voice: ${error instanceof Error ? error.message : error}`);
      process.exit(1);
    }
  );
}
/* c8 ignore stop */
