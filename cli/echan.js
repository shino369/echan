#!/usr/bin/env node
// echan: the one client for the E-chan desktop app. Hooks, kyoten-voice, and agents all use it.
import { spawn as nodeSpawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import path from 'node:path';
import { NotRunningError, request, stopDaemon } from '../src/shared/client.js';
import {
  daemonSocketPath,
  dataDir,
  installPath,
  modelDir,
  modelsDir,
  readAuthToken,
  samePath,
  settingsPath,
  socketPath,
  userMotionsPath,
} from '../src/shared/paths.js';
import { loadJson } from '../src/shared/store.js';
import { mergeUserCues, motionSet } from '../src/shared/motions.js';
import {
  loadFlags,
  loadRawConfig,
  migrateLegacyConfigSafely,
  setFlag,
  updateConfig,
  updateTtsConfig,
} from '../src/shared/config.js';
import {
  BUILTIN_MODEL,
  configuredModelName,
  deriveModelName,
  isModelDir,
  modelChoices,
  modelDirFor,
  resolveModel,
  selectModel,
  validModelName,
} from '../src/shared/models.js';
import { startApp } from '../src/daemon/app.js';
import { install, uninstall } from '../install/index.js';
import { dshHome, HARNESSES } from '../install/targets.js';
import { recordClone, setup } from './setup.js';
import { checkInstallTarget, download, installModel, packModel, pinnedModel } from './assets.js';
import { assertModelSpelling } from '../src/tools/import-files.js';
import { installSpeech } from './speech.js';
import { loadConfig, VOICE_LANGUAGES } from '../src/voice/config.js';
import { importViewer } from '../src/tools/import-viewer.js';
import { importModel, locateModel3 } from '../src/tools/import-model.js';
import { runCompanion } from './companion.js';

export const USAGE = `Usage: echan <command> [options]

Cue level (names from the motion set; list them with: echan cues)
  cue <name> [--for <s>]          Play a cue, e.g. echan cue teasing
  cues                            List cue names with descriptions
  state <group>=<option>…         Persistent props, e.g. echan state outfit=pop arms=up
  look <mode>                     cursor, user, screen, left, right, up, down, away
  text <line> [--for <s>]         Show a line in the dialogue box, without voice
  ui <key>=on|off…                bubble, hooks, mute

Direct level (any rig parameter; list them with: echan rig)
  params <Id>=<value>… [--fade <s>] [--hold <s>]   Hold values until released (or for --hold)
  release [<Id>…|all] [--fade <s>]                 Give parameters back (default: all)
  expression <id|none>            Fade a runtime expression in or out
  clip <name|none>                Play a clip (Idle, Blink, Nod, Shake, Talk)
  behaviors <key>=on|off…         blink, breath, idle
  send <json|->                   Send any protocol command (timeline, define, batch); - reads stdin

Queries
  status                          Current cue, state, held parameters, all values (JSON)
  rig                             Parameters with ranges, expressions, clips, cues, states (JSON)
  snapshot <out.png> [--scale <0.1..1>]   Save a transparent PNG of her current pose
  ping                            Exit 0 when the app is running

Voice and avatar (single config.json in the data folder; on also records this clone for hooks
copied out of it, such as the kyoten plugin)
  voice on                        Turn voice on and start the engine
  voice off                       Turn voice off, stop speaking, and stop the engine
  voice language [ja|en|zh]       Select a voice language (en/zh ask before downloading; --yes approves)
  voice setup en|zh|en-whisper [--yes]
                                  Prepare optional speech without changing the selected language
  voice install [--version <v>] [--no-modify-path]
                                  Install speech.cpp with its official installer script (latest,
                                  or <v>); the installer checks SHA-256 and adds it to PATH unless
                                  --no-modify-path is given
  voice <command…>                Any engine command: status, stop, model, voice, language, english, asr, test,
                                  make, import (echan voice help prints their usage)
  bubble on|off                   Show or hide the speech bubble (also controls bubble fallback)
  progress on|off                 Speak or show mid-task progress notes on PostToolUse
  control on|off                  Full control mode: hook replies, summaries, progress notes and
                                  avatar cues stay silent, so you drive voice, bubble and avatar
                                  yourself (say, cue, text)
  say [--cue <name>|none] [--wait] <line>
                                  Speak one line as written with its leading voice tag, no tagger
                                  and no summary, e.g. echan say "[囁き]しーっ……": the tagless text
                                  goes in the bubble and the tag's cue plays; --cue overrides the
                                  cue (none plays none); --wait returns when the line finishes.
                                  Inside the line, Irodori-TTS v5 takes English free-form tags
                                  ([gentle, breathy], [soft inhalation]) and scoped tags (<soft>,
                                  <slow>, …), Drama-3-Japanese its Japanese inline tags ([吐息], …);
                                  tags stay out of the bubble
  avatar on|off                   Show E-chan on the desktop (starts the app), or quit her
  model [name]                    List installed models, or switch the avatar model (reloads the app)
  daemon status|stop              The background process that speaks: show it, or stop it
  companion <subcommand…>         Manage the optional tailnet Web/PWA companion bridge (echan companion help)
  off                             Turn everything off: avatar, voice, control mode, engine, and daemon

Setup
  setup [--voice-config <kyoten-voice config.json>]
                                  Record this clone, check what each mode needs (with Fix lines)
  install [--harness claude,codex,agy,dsh] [--scope global|project] [--project <dir>] [--yes]
                                  Add the echan hook and skills to each CLI (asks for the scope;
                                  every changed file is backed up first). In a kyoten workspace it
                                  warns first: use the kyoten plugin there (--yes installs anyway)
                                  Global scope detects an existing DSH home. In kyoten or before
                                  DSH setup, use --harness dsh --scope global
  uninstall [--harness …] [--scope …] [--project <dir>]
                                  Remove exactly what install added
  fetch [--model echan|emma] [--file <archive>] [--force]
                                  Install missing E-chan and Emma models, preserving the selection.
                                  --file and --force default to E-chan. See LICENSE for personal use.
  pack-model --version <v> [--model <name>] [--out <dir>]
                                  Maintainer: pack the active model (or --model <name>) as a release
                                  asset and pin it
  import <viewer.html | folder | model3.json> [--model3 <model3.json>] [--name <name>] [--out <dir>] [--force]
      Convert into <data>/models/avatars/<name> (derived from the source unless --name), select it, and
      reload a running app; --out <dir> writes directly to a folder without changing the selection

Exit codes: 0 done, 1 refused or failed (with a Fix line), 2 usage error, 3 app not running.`;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @typedef {{
 *   out: (s: string) => void, err: (s: string) => void,
 *   settingsFile?: string, installFile?: string, daemonSocket?: string, root?: string,
 *   startApp?: () => void, home?: string, cwd?: string, env?: NodeJS.ProcessEnv,
 *   ask?: (question: string) => Promise<string>, fetch?: typeof fetch, modelDir?: string, setupOptions?: Partial<import('./setup.js').SetupOptions>,
 *   importViewer?: typeof importViewer, importModel?: typeof importModel, request?: typeof request, socketPath?: string,
 *   readStdin?: () => Promise<string>, writeFile?: (file: string, data: Buffer) => void,
 *   spawn?: typeof nodeSpawn, lockOptions?: { lockTimeoutMs?: number, staleMs?: number },
 *   daemonStartMs?: number, installSpeech?: typeof installSpeech,
 *   prepare?: typeof import('./voice-setup.js').prepareVoice,
 *   activate?: typeof import('../src/voice/voice.js').activatePrepared,
 *   setupUI?: import('./voice-setup.js').Options
 * }} Deps
 */

class UsageError extends Error {}

/** @param {string} s */
function onOff(s) {
  if (s === 'on' || s === 'true') return true;
  if (s === 'off' || s === 'false') return false;
  throw new UsageError(`expected on or off, got "${s}"`);
}

/** @param {string[]} pairs @param {(v: string) => unknown} convert */
function keyValues(pairs, convert) {
  if (pairs.length === 0) throw new UsageError('expected one or more key=value pairs');
  return Object.fromEntries(
    pairs.map((pair) => {
      const at = pair.indexOf('=');
      if (at <= 0) throw new UsageError(`expected key=value, got "${pair}"`);
      return [pair.slice(0, at), convert(pair.slice(at + 1))];
    })
  );
}

/** @param {string | undefined} s @param {string} name */
function number(s, name) {
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new UsageError(`${name} must be a number, got "${s}"`);
  return n;
}

/** @param {string} s */
const noneToNull = (s) => (s === 'none' ? null : s);

/**
 * Turns a command line into one protocol command.
 * @param {string} name
 * @param {string[]} args
 * @param {() => Promise<string>} readStdin
 */
export async function toCommand(name, args, readStdin) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      for: { type: 'string' },
      fade: { type: 'string' },
      hold: { type: 'string' },
    },
  });
  const one = () => {
    if (positionals.length !== 1) throw new UsageError(`${name} takes one argument`);
    return positionals[0];
  };
  const extra = Object.fromEntries(
    Object.entries({
      for: number(values.for, '--for'),
      fade: number(values.fade, '--fade'),
      hold: number(values.hold, '--hold'),
    }).filter(([, v]) => v !== undefined)
  );
  switch (name) {
    case 'cue':
      return { cue: one(), ...extra };
    case 'state':
      return { state: keyValues(positionals, String) };
    case 'look':
      return { look: one() };
    case 'text':
      if (positionals.length === 0) throw new UsageError('text takes the line to show');
      return { text: positionals.join(' '), ...extra };
    case 'ui':
      return { op: 'ui', ...keyValues(positionals, onOff) };
    case 'behaviors':
      return { op: 'behaviors', ...keyValues(positionals, onOff) };
    case 'params':
      return { op: 'params', values: keyValues(positionals, (v) => number(v, 'value')), ...extra };
    case 'release':
      return {
        op: 'release',
        params: positionals.length === 0 || positionals.includes('all') ? 'all' : positionals,
        ...extra,
      };
    case 'expression':
      return { op: 'expression', id: noneToNull(one()) };
    case 'clip':
      return { op: 'clip', id: noneToNull(one()) };
    default: {
      const source = one();
      const text = source === '-' ? await readStdin() : source;
      try {
        return JSON.parse(text);
      } catch {
        throw new UsageError('send takes one JSON command (or - to read it from stdin)');
      }
    }
  }
}

/**
 * One request to the app, or with `daemon` to the background daemon; a `json` body makes it a POST.
 * @param {Deps} deps @param {string} route
 * @param {{ json?: unknown, daemon?: boolean, timeoutMs?: number }} [o]
 */
function call(deps, route, { json, daemon = false, timeoutMs } = {}) {
  const custom = daemon ? deps.daemonSocket : deps.socketPath;
  const ctx = deps.env ? { env: deps.env } : {};
  const token = custom ? null : readAuthToken(dataDir(ctx));
  /* c8 ignore next 5 -- Windows refuses to dial an unauthenticated pipe before auth.token exists */
  if (!custom && !deps.request && process.platform === 'win32' && !token) {
    return Promise.reject(
      new NotRunningError('E-chan is not running. Fix: pnpm start (in the echan clone)')
    );
  }
  return (deps.request ?? request)({
    socketPath:
      custom ?? (daemon ? daemonSocketPath({ ...ctx, token }) : socketPath({ ...ctx, token })),
    path: route,
    ...(token && { token }),
    ...(json !== undefined && { method: /** @type {const} */ ('POST'), json }),
    ...(timeoutMs !== undefined && { timeoutMs }),
  });
}

/**
 * Resolves undefined instead of rejecting when nothing is listening.
 * @template T @param {Promise<T>} pending @returns {Promise<T | undefined>}
 */
const unlessDown = (pending) =>
  pending.catch((error) => {
    if (!(error instanceof NotRunningError)) throw error;
    return undefined;
  });

/** Records this clone in install.json, for hooks copied out of it. @param {Deps} deps */
const record = (deps) => recordClone(deps.installFile ?? installPath(), deps.root ?? ROOT);

/** The config file: a test override, else the real one in the data folder. @param {Deps} deps */
const settingsFileOf = (deps) => deps.settingsFile ?? settingsPath();

/** @param {{ status: number, json?: any }} res */
function responseError(res) {
  const { error, fix } = res.json ?? {};
  return `${error ?? `HTTP ${res.status}`}${fix ? `\nFix: ${fix}` : ''}`;
}

/** @param {Deps} deps @param {{ status: number, json?: any }} res */
function failed(deps, res) {
  deps.err(`Error: ${responseError(res)}`);
  return 1;
}

/** @param {string} name @param {string[]} args @param {Deps} deps */
async function runControl(name, args, deps) {
  const command = await toCommand(name, args, deps.readStdin ?? readStdin);
  const res = await call(deps, '/v1/command', { json: command });
  if (res.status !== 200) return failed(deps, res);
  for (const note of res.json.notes ?? []) deps.out(`note: ${note}`);
  deps.out(`ok (cue: ${res.json.cue})`);
  return 0;
}

/** @param {any} json @param {Deps} deps */
const printJson = (json, deps) => deps.out(JSON.stringify(json, null, 2));

/**
 * A query command: GET [route] and show the answer.
 * @param {string} route @param {(json: any, deps: Deps) => void} [show]
 * @returns {(args: string[], deps: Deps) => Promise<number>}
 */
const query =
  (route, show = printJson) =>
  async (_args, deps) => {
    const res = await call(deps, route);
    if (res.status !== 200) return failed(deps, res);
    show(res.json, deps);
    return 0;
  };

/** @type {Record<string, (args: string[], deps: Deps) => Promise<number>>} */
const QUERIES = {
  status: query('/v1/state'),
  rig: query('/v1/rig'),
  cues: query('/v1/cues', (json, deps) => {
    for (const c of json.cues) {
      deps.out(`${c.name.padEnd(10)} ${c.description}${c.duration ? ` (${c.duration} s)` : ''}`);
    }
  }),
  ping: query('/v1/health', (json, deps) =>
    deps.out(`E-chan ${json.version} is running (pid ${json.pid})`)
  ),
  async snapshot(args, deps) {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { scale: { type: 'string' } },
    });
    if (positionals.length !== 1) throw new UsageError('snapshot takes the output PNG path');
    const scale = number(values.scale, '--scale') ?? 1;
    const res = await call(deps, `/v1/snapshot?scale=${scale}`);
    if (res.status !== 200) return failed(deps, res);
    (deps.writeFile ?? writeFileSync)(positionals[0], /** @type {Buffer} */ (res.body));
    deps.out(`Saved ${positionals[0]}`);
    return 0;
  },
};

/**
 * Runs src/voice/voice.js (kyoten-voice's engine CLI) with the arguments, in this terminal.
 * @param {string[]} args @param {Deps} deps @returns {Promise<number>}
 */
function voiceCli(args, deps) {
  /* c8 ignore next -- the real spawn */
  const spawn = deps.spawn ?? nodeSpawn;
  const script = path.join(deps.root ?? ROOT, 'src', 'voice', 'voice.js');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], {
      stdio: 'inherit',
      windowsHide: true,
    });
    child.once('error', () => resolve(1));
    child.once('close', (code) => resolve(code ?? 1));
  });
}

/** Asks the daemon to stop playback and reports it. @param {Deps} deps */
async function stopPlayback(deps) {
  const res = await unlessDown(call(deps, '/v1/stop', { json: {}, daemon: true }));
  if (res && res.status !== 200) return failed(deps, res);
  deps.out('voice off');
  return 0;
}

/** Turns voice off: clears the switch and stops playback. @param {Deps} deps */
async function stopVoice(deps) {
  setFlag(settingsFileOf(deps), 'voice', false, deps.lockOptions);
  return stopPlayback(deps);
}

/** @param {string[]} args @param {Deps} deps */
async function runVoiceInstall(args, deps) {
  const { values } = parseArgs({
    args,
    options: { version: { type: 'string' }, 'no-modify-path': { type: 'boolean', default: false } },
  });
  await (deps.installSpeech ?? installSpeech)({
    ...(values.version !== undefined && { version: values.version }),
    ...(values['no-modify-path'] && { noModifyPath: true }),
    ...(deps.fetch && { fetchImpl: deps.fetch }),
  });
  deps.out(
    'Next: node cli/echan.js voice on (Irodori weights download on first start; Drama-3 is a manual download: docs/voice.md)'
  );
  return 0;
}

/** Interrupt both the daemon and standalone Japanese previews.
 * @param {Deps} deps */
async function interruptVoice(deps) {
  const [res, code] = await Promise.all([
    unlessDown(call(deps, '/v1/stop', { json: {}, daemon: true })),
    voiceCli(['stop'], deps),
  ]);
  return res && res.status !== 200 ? failed(deps, res) : code;
}

/** A language write must not create a partial tts object before migration.
 * Keep the legacy source and daemon in the same profile as the voice CLI.
 * @param {Deps} deps */
async function migrateVoiceSettings(deps) {
  const file = settingsFileOf(deps);
  const env = deps.env ?? process.env;
  const dir = env.ECHAN_VOICE_DIR || path.join(deps.root ?? ROOT, 'src', 'voice');
  await migrateLegacyConfigSafely(
    file,
    {
      legacyVoiceFile: path.join(dir, 'config.json'),
      stateFile: path.join(path.dirname(file), 'state.json'),
    },
    () => stopDaemon(cliCtx(deps))
  );
}

/** Include hand edits to the active route, but ignore unrelated settings
 * such as captions, progress and the summary editor. @param {string} file */
function voiceRevision(file) {
  const { voice, control, tts = {} } = loadRawConfig(file);
  return JSON.stringify([
    loadJson(file + '.voice-revision', null),
    voice,
    control,
    tts?.language,
    tts?.english,
    tts?.engine,
    tts?.model,
    tts?.device,
    tts?.speech,
    tts?.voice,
    tts?.voiceFile,
  ]);
}

/** @param {string} file */
function playbackGeneration(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return null;
    throw error;
  }
}

/** @param {Deps} deps @param {import('./voice-setup.js').Target} target @param {boolean} [yes]
 * @param {(signal:AbortSignal)=>Promise<number>} [activate] */
async function prepare(deps, target, yes = false, activate) {
  const setup = deps.prepare ?? (await import('./voice-setup.js')).prepareVoice;
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  const signal = deps.setupUI?.signal
    ? AbortSignal.any([deps.setupUI.signal, controller.signal])
    : controller.signal;
  process.once('SIGINT', interrupt);
  try {
    await setup(target, { yes, ask: deps.ask, report: deps.out, ...deps.setupUI, signal });
    signal.throwIfAborted();
    return activate ? await activate(signal) : 0;
  } finally {
    process.off('SIGINT', interrupt);
  }
}

/** @param {string[]} args @param {Deps} deps */
async function runVoice(args, deps) {
  const [sub] = args;
  if (sub === undefined) throw new UsageError('voice takes on, off, or an engine command');
  if (sub === 'install') return runVoiceInstall(args.slice(1), deps);
  const yes = args.length === 3 && args[2] === '--yes';
  if (sub === 'setup') {
    const target = args[1];
    if (
      (args.length !== 2 && !yes) ||
      (target !== 'en' && target !== 'zh' && target !== 'en-whisper')
    )
      throw new UsageError('voice setup en|zh|en-whisper [--yes]');
    await prepare(deps, target, yes);
    deps.out('Voice ready: ' + target);
    return 0;
  }
  const legacyEnglish = sub === 'english' && args[1] === 'on' && args.length === 2;
  if (sub === 'language' || legacyEnglish) {
    const file = settingsFileOf(deps);
    if (args.length === 1) {
      await migrateVoiceSettings(deps);
      deps.out('Voice language: ' + loadConfig(file).language);
      return 0;
    }
    const language = legacyEnglish ? 'en' : args[1];
    if (
      (args.length !== 2 && !(yes && language !== 'ja')) ||
      !Object.hasOwn(VOICE_LANGUAGES, language)
    )
      throw new UsageError('voice language [ja|en|zh]');
    await migrateVoiceSettings(deps);
    const revision = voiceRevision(file);
    const needsSetup = legacyEnglish || yes || loadFlags(file).voice;
    const optional = language === 'en' || language === 'zh';
    if (optional && needsSetup) {
      await prepare(deps, language, yes);
      if (voiceRevision(file) !== revision)
        throw Error('Voice settings changed during setup. Select the language again.');
      const stopped = await interruptVoice(deps);
      if (stopped !== 0) return stopped;
      deps.setupUI?.signal?.throwIfAborted();
    }
    updateTtsConfig(
      file,
      (tts) => {
        if (optional && needsSetup && voiceRevision(file) !== revision)
          throw Error('Voice settings changed during setup. Select the language again.');
        delete tts.english;
        return { ...tts, language };
      },
      deps.lockOptions
    );
    const stopped = optional && needsSetup ? 0 : await interruptVoice(deps);
    if (stopped !== 0) return stopped;
    deps.out('Voice language: ' + language);
    return 0;
  }
  if (sub === 'test') {
    await migrateVoiceSettings(deps);
    const config = loadConfig(settingsFileOf(deps));
    const text = args.slice(args[1] === '--harness' ? 3 : 1).join(' ');
    if (config.language !== 'ja') {
      return sendSpeech(deps, { text, wait: true }, '/v1/voice-test');
    }
  }
  if (sub === 'stop') return interruptVoice(deps);
  if (sub === 'english' && args.length === 2) {
    const code = await voiceCli(args, deps);
    return code === 0 ? interruptVoice(deps) : code;
  }
  if (sub !== 'on' && sub !== 'off') return voiceCli(args, deps);
  if (sub === 'off') {
    const stopped = await stopVoice(deps);
    const engine = await voiceCli(['off'], deps);
    return stopped === 0 ? engine : stopped;
  }
  await migrateVoiceSettings(deps);
  const file = settingsFileOf(deps);
  let revision = voiceRevision(file);
  const language = loadConfig(file).language;
  if (language !== 'ja') {
    const check = () => {
      if (voiceRevision(file) !== revision)
        throw Error('Voice settings changed. Try voice on again.');
    };
    const started = await prepare(deps, language, false, async (signal) => {
      check();
      const activate = deps.activate ?? (await import('../src/voice/voice.js')).activatePrepared;
      return activate(
        args.slice(1),
        {
          check,
          saved: () => {
            revision = voiceRevision(file);
          },
        },
        () => {
          updateConfig(
            file,
            (current) => {
              check();
              return { ...current, voice: true };
            },
            { ...deps.lockOptions, voiceIntent: true }
          );
        },
        signal
      );
    });
    if (started !== 0) return started;
  } else setFlag(file, 'voice', true, deps.lockOptions);
  record(deps);
  deps.out('voice on');
  return language === 'ja' ? voiceCli(args, deps) : 0;
}

/**
 * Detect installed CLIs by their config folders. DSH only accepts a home overlay.
 * @param {string} home @param {NodeJS.ProcessEnv} env
 * @param {import('../install/targets.js').Scope} scope
 * @returns {import('../install/targets.js').Harness[]}
 */
function detectHarnesses(home, env, scope) {
  /** @type {import('../install/targets.js').Harness[]} */
  const found = [];
  if (existsSync(path.join(home, '.claude'))) found.push('claude');
  if (existsSync(env.CODEX_HOME ?? path.join(home, '.codex'))) found.push('codex');
  if (existsSync(path.join(home, '.gemini'))) found.push('agy');
  if (scope === 'global' && statSync(dshHome(home, env), { throwIfNoEntry: false })?.isDirectory())
    found.push('dsh');
  return found;
}

/**
 * Why a direct install does not belong in a kyoten workspace.
 * @param {string} project @param {string} scope
 */
function kyotenWarning(project, scope) {
  const harm =
    scope === 'project'
      ? "it runs the hooks twice beside the plugin and writes this machine's clone path into kyoten's tracked .codex/hooks.json and .agents/hooks.json"
      : 'the global entries run here too, so it runs the hooks twice beside the plugin';
  return [
    `Warning: ${project} is a kyoten workspace. Add echan there as a kyoten plugin instead:`,
    '  pnpm plugin add --url shino369/echan --hook echan --skill echan asmr   # or --dir <clone>',
    `kyoten then wires it into every CLI from git-ignored files. A direct install there: ${harm}.`,
  ].join('\n');
}

/** @param {string[]} args @param {Deps} deps @param {'install' | 'uninstall'} mode */
async function runInstall(args, deps, mode) {
  /* c8 ignore next -- the real environment */
  const env = deps.env ?? process.env;
  const { values } = parseArgs({
    args,
    options: {
      harness: { type: 'string' },
      scope: { type: 'string' },
      project: { type: 'string' },
      yes: { type: 'boolean' },
    },
  });
  /* c8 ignore next 2 -- the real home and folder */
  const home = deps.home ?? os.homedir();
  const cwd = deps.cwd ?? process.cwd();
  const requested = values.harness?.split(',').map((h) => h.trim());
  for (const h of requested ?? []) {
    if (!HARNESSES.includes(/** @type {any} */ (h)))
      throw new UsageError(`unknown harness "${h}" (claude, codex, agy, dsh)`);
  }
  const explicitDsh = values.harness === 'dsh';
  if (env.ECHAN_VIA_KYOTEN === '1' && !explicitDsh) {
    deps.err(
      'Error: kyoten already runs the echan hook.\nFix: use --harness dsh --scope global for the native DSH plugin, or install other CLIs from the clone outside kyoten.'
    );
    return 1;
  }
  let scope = values.scope;
  if (scope === undefined) {
    if (!deps.ask) throw new UsageError('pass --scope global or --scope project');
    const project = path.resolve(values.project ?? cwd);
    const answer = (
      await deps.ask(
        `${mode === 'install' ? 'Install for' : 'Uninstall from'} every project (global) or only ${project} (project)? [global/project] `
      )
    )
      .trim()
      .toLowerCase();
    scope = answer.startsWith('g') ? 'global' : answer.startsWith('p') ? 'project' : undefined;
    if (!scope) throw new UsageError(`expected global or project, got "${answer}"`);
  }
  if (scope !== 'global' && scope !== 'project') {
    throw new UsageError(`--scope is global or project, got "${scope}"`);
  }
  const harnesses = requested ?? detectHarnesses(home, env, scope);
  if (harnesses.length === 0) {
    throw new UsageError(
      'no agent CLI found for this scope; pass --harness or use --scope global for DSH'
    );
  }
  const project = path.resolve(values.project ?? cwd);
  if (!explicitDsh && mode === 'install' && existsSync(path.join(project, '.kyoten'))) {
    const dshOnly = harnesses.length === 1 && harnesses[0] === 'dsh';
    deps.err(
      dshOnly
        ? `Warning: ${project} is a kyoten workspace. This installs the native DSH plugin for all profiles.`
        : kyotenWarning(project, scope)
    );
    if (!values.yes) {
      if (!deps.ask) {
        deps.err(
          dshOnly
            ? 'Fix: run pnpm plugin run echan install --harness dsh --scope global'
            : 'Fix: add echan as a kyoten plugin, or pass --yes to install directly anyway'
        );
        return 1;
      }
      const answer = (await deps.ask('Install anyway? [y/N] ')).trim().toLowerCase();
      if (!answer.startsWith('y')) {
        deps.err('Not installed.');
        return 1;
      }
    }
  }
  const options = {
    harnesses: /** @type {import('../install/targets.js').Harness[]} */ (harnesses),
    scope: /** @type {'global' | 'project'} */ (scope),
    project,
    home,
    env,
  };
  if (mode === 'install') record(deps);
  const results =
    mode === 'install' ? install({ ...options, clone: deps.root ?? ROOT }) : uninstall(options);
  let failed = false;
  for (const r of results) {
    if (r.refused) {
      deps.out(`${r.harness}: skipped: ${r.refused}`);
      failed = true;
      continue;
    }
    const file = r.changed
      ? `${r.hooksFile} updated${r.backup ? ` (backup: ${r.backup})` : ''}`
      : `${r.hooksFile} unchanged`;
    deps.out(`${r.harness}: ${file}${r.skill ? `; skill ${r.skill}` : ''}`);
    if (r.note) deps.out(`  ${r.note}`);
  }
  return failed ? 1 : 0;
}

/** @param {string[]} args @param {Deps} deps */
async function runSetup(args, deps) {
  const { values } = parseArgs({ args, options: { 'voice-config': { type: 'string' } } });
  const root = deps.root ?? ROOT;
  const configFile = settingsFileOf(deps);
  const ctx = cliCtx(deps);
  const env = deps.env ?? process.env;
  const override = env.ECHAN_MODEL ? path.resolve(env.ECHAN_MODEL) : null;
  const modelName = configuredModelName(configFile);
  const modelNameOk = validModelName(modelName);
  /** @type {{ modelDir: string, modelName?: string, modelOverride?: boolean, modelError?: string }} */
  const modelOptions = override
    ? { modelDir: override, modelOverride: true }
    : modelNameOk
      ? { modelDir: modelDirFor(modelName, ctx), modelName }
      : {
          modelDir: modelDir(ctx),
          modelError: `invalid model name in config.json: ${JSON.stringify(modelName)}`,
        };
  const { checks, notes } = await setup({
    root,
    installFile: deps.installFile ?? installPath(),
    configFile,
    ...modelOptions,
    // After importing a voice config, so its "tts.speech" path counts.
    speech: () => loadConfig(configFile, { voiceDir: path.join(root, 'src', 'voice') }).speech,
    ...(values['voice-config'] && { voiceConfig: path.resolve(values['voice-config']) }),
    ...deps.setupOptions,
  });
  for (const note of notes) deps.out(note);
  for (const c of checks) {
    deps.out(`${c.ok ? '✓' : '✗'} ${c.name}: ${c.detail}${c.ok ? '' : `\n  Fix: ${c.fix}`}`);
  }
  deps.out(
    'Next: node cli/echan.js voice on and/or avatar on, then node cli/echan.js install (or the kyoten plugin)'
  );
  return checks.some((c) => c.required && !c.ok) ? 1 : 0;
}

/** @param {string[]} args @param {Deps} deps */
async function runFetch(args, deps) {
  const { values } = parseArgs({
    args,
    options: {
      model: { type: 'string' },
      file: { type: 'string' },
      force: { type: 'boolean', default: false },
    },
  });
  const root = deps.root ?? ROOT;
  const file = path.join(root, 'assets.json');
  const selected = values.model?.toLowerCase();
  if (selected !== undefined && selected !== 'emma' && selected !== 'echan')
    throw new UsageError('fetch --model takes echan or emma');
  // A local file and the legacy replacement flag always address one archive.
  const pins = JSON.parse(readFileSync(file, 'utf8'));
  // A missing or all-null optional pin is a placeholder. Partial releases must still validate.
  const emptyEmma =
    pins.emma == null ||
    (typeof pins.emma === 'object' &&
      !Array.isArray(pins.emma) &&
      Object.values(pins.emma).every((v) => v == null));
  const both = !selected && !values.file && !values.force && !emptyEmma;
  const names = both ? ['echan', 'emma'] : [selected ?? 'echan'];
  for (const name of names) {
    const emma = name === 'emma';
    const model = pinnedModel(pins, emma ? 'emma' : 'model');
    const target = emma
      ? modelDirFor('Emma', cliCtx(deps))
      : (deps.modelDir ?? modelDir(cliCtx(deps)));
    const label = emma ? 'Emma' : 'E-chan';
    if (!values.file && !values.force && isModelDir(target)) {
      if (emma) assertModelSpelling(target);
      deps.out(`Keeping installed ${label} model in ${target}`);
      continue;
    }
    await fetchOne(
      deps,
      { model, modelDir: target, library: emma, force: values.force },
      label,
      values.file
    );
  }
  deps.out('The model is for personal use only; see LICENSE.');
  return 0;
}

/** @param {Deps} deps @param {import('./assets.js').InstallTarget} destination @param {string} label @param {string|undefined} local */
async function fetchOne(deps, destination, label, local) {
  const { model, modelDir: target } = destination;
  let archive = local && path.resolve(local);
  /** @type {string | null} */
  let temp = null;
  try {
    if (!archive) {
      checkInstallTarget(destination);
      mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      temp = mkdtempSync(path.join(path.dirname(target), '.download-'));
      archive = path.join(temp, model.name);
      deps.out(`Downloading ${model.name} (${(model.bytes / 1e6).toFixed(1)} MB)`);
      await download(model, archive, deps.fetch);
    }
    const result = await installModel({ archive, ...destination });
    deps.out(`Installed ${label} model ${model.version} in ${result.modelDir}`);
    if (result.kept) deps.out(`The previous model is kept in ${result.kept}`);
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true });
  }
}

/** @param {string[]} args @param {Deps} deps */
async function runPackModel(args, deps) {
  const { values } = parseArgs({
    args,
    options: { version: { type: 'string' }, model: { type: 'string' }, out: { type: 'string' } },
  });
  if (!values.version) throw new UsageError('pack-model needs --version, e.g. --version 2.2');
  const root = deps.root ?? ROOT;
  let source = deps.modelDir;
  if (!source) {
    const env = deps.env ?? process.env;
    const name = values.model ?? configuredModelName(settingsFileOf(deps));
    if (values.model === undefined && env.ECHAN_MODEL) {
      source = path.resolve(env.ECHAN_MODEL);
      if (!isModelDir(source)) {
        throw new Error(
          `ECHAN_MODEL model folder is not installed at ${source}\nFix: unset ECHAN_MODEL or pass --model <name>`
        );
      }
    } else {
      if (!validModelName(name)) {
        throw new UsageError(
          `invalid model name "${name}": use a folder name without slashes or leading dots`
        );
      }
      source = modelDirFor(name, cliCtx(deps));
      if (!isModelDir(source)) {
        throw new Error(
          `model "${name}" is not installed at ${source}\nFix: echan model lists installed models; echan import <model> adds one`
        );
      }
    }
  }
  const { file, model } = await packModel({
    // The active model or ECHAN_MODEL can select Emma even without an explicit flag.
    emma: /^emma(?:-r\d+)?$/i.test(path.basename(source)),
    modelDir: source,
    licenseFile: path.join(root, 'LICENSE'),
    outDir: path.resolve(values.out ?? '.'),
    version: values.version,
    assetsFile: path.join(root, 'assets.json'),
  });
  deps.out(`Packed ${file} (${model.bytes} bytes, SHA-256 ${model.sha256})`);
  deps.out(`Pinned in assets.json. Release it as tag ${model.tag} with that file attached.`);
  return 0;
}

/** @param {string[]} args @param {Deps} deps */
async function runBubble(args, deps) {
  const [sub] = args;
  if (sub !== 'on' && sub !== 'off') throw new UsageError('bubble takes on or off');
  const on = sub === 'on';
  setFlag(settingsFileOf(deps), 'bubble', on, deps.lockOptions);
  await unlessDown(call(deps, '/v1/command', { json: { op: 'ui', bubble: on } }));
  deps.out(`bubble ${sub}`);
  return 0;
}

/** @param {string[]} args @param {Deps} deps */
async function runProgress(args, deps) {
  const [sub] = args;
  if (sub !== 'on' && sub !== 'off') throw new UsageError('progress takes on or off');
  setFlag(settingsFileOf(deps), 'progress', sub === 'on', deps.lockOptions);
  deps.out(`progress ${sub}`);
  return 0;
}

/** @param {string[]} args @param {Deps} deps */
async function runControlMode(args, deps) {
  const [sub] = args;
  if (sub !== 'on' && sub !== 'off') throw new UsageError('control takes on or off');
  setFlag(settingsFileOf(deps), 'control', sub === 'on', deps.lockOptions);
  deps.out(`control ${sub}`);
  return 0;
}

/** Asks a running app to quit and reports it. @param {Deps} deps */
async function quitApp(deps) {
  const res = await unlessDown(call(deps, '/v1/quit', { json: {} }));
  if (res && res.status !== 200) return failed(deps, res);
  deps.out('avatar off');
  return 0;
}

/** Turns the avatar off: clears the switch and asks a running app to quit. @param {Deps} deps */
async function stopAvatar(deps) {
  setFlag(settingsFileOf(deps), 'avatar', false, deps.lockOptions);
  return quitApp(deps);
}

/** @param {string[]} args @param {Deps} deps */
async function runAvatar(args, deps) {
  const [sub] = args;
  if (sub !== 'on' && sub !== 'off') throw new UsageError('avatar takes on or off');
  if (sub === 'off') return stopAvatar(deps);
  setFlag(settingsFileOf(deps), 'avatar', true, deps.lockOptions);
  record(deps);
  const running = await call(deps, '/v1/health').then(
    (res) => res.status === 200,
    () => false
  );
  /* c8 ignore next -- the real app */
  if (!running) (deps.startApp ?? startApp)();
  deps.out(running ? 'avatar on (E-chan is already up)' : 'avatar on (starting E-chan)');
  return 0;
}

/** @param {string[]} args @param {Deps} deps */
async function runDaemon(args, deps) {
  const [sub] = args;
  if (sub !== 'status' && sub !== 'stop') throw new UsageError('daemon takes status or stop');
  const res = await unlessDown(
    sub === 'status'
      ? call(deps, '/v1/status', { daemon: true })
      : call(deps, '/v1/exit', { json: {}, daemon: true })
  );
  if (!res) {
    deps.out('daemon is not running (a hook starts it when voice or avatar is on)');
    return sub === 'status' ? 3 : 0;
  }
  if (res.status !== 200) return failed(deps, res);
  deps.out(sub === 'status' ? JSON.stringify(res.json, null, 2) : 'daemon stopped');
  return 0;
}

const DAEMON_START_MS = 5000;
const SAY_START_MS = 120_000;
const SAY_WAIT_MS = 600_000;

/**
 * Starts the daemon detached (no hook event) and waits until its status answers.
 * @param {Deps} deps
 * @returns {Promise<boolean>}
 */
async function startDaemonDetached(deps) {
  const spawnImpl = deps.spawn ?? nodeSpawn;
  const script = path.join(deps.root ?? ROOT, 'src', 'daemon', 'main.js');
  try {
    const child = spawnImpl(process.execPath, [script], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, ...deps.env },
    });
    // An asynchronous spawn failure (EACCES, EMFILE) emits 'error' instead of throwing.
    child.on('error', () => {});
    child.unref?.();
  } catch {
    return false;
  }
  const deadline = Date.now() + (deps.daemonStartMs ?? DAEMON_START_MS);
  for (;;) {
    const res = await unlessDown(call(deps, '/v1/status', { daemon: true }));
    if (res && res.status === 200) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Cue names from the motion set on disk (the active model's motions.json, else the clone's, plus
 * saved user cues), for checking --cue while the app is not running.
 * @param {Deps} deps
 * @returns {string[]}
 */
function motionCueNames(deps) {
  const ctx = cliCtx(deps);
  const env = deps.env ?? process.env;
  const fallback = path.join(deps.root ?? ROOT, 'motions.json');
  const user = loadJson(userMotionsPath(ctx), null);
  try {
    const dir = env.ECHAN_MODEL
      ? path.resolve(env.ECHAN_MODEL)
      : modelDirFor(configuredModelName(settingsFileOf(deps)), ctx);
    const own = path.join(dir, 'motions.json');
    const ownMotions = existsSync(own);
    const motions = loadJson(ownMotions ? own : fallback, null);
    const rig = loadJson(path.join(dir, 'rig.json'), null);
    if (rig) {
      const set = motionSet({ motions, ownMotions }, rig);
      return Object.keys(mergeUserCues(set, user, rig).set.cues);
    }
    return Object.keys({ ...motions?.cues, ...user?.cues });
  } catch {
    return [];
  }
}

/** Capture before any asynchronous cue lookup, import, setup or daemon start.
 * @param {string} text @param {Deps} deps */
function pendingWhisper(text, deps) {
  if (!/^\s*\[(?:whispers?|囁き)\]/.test(text)) return;
  const file = settingsFileOf(deps);
  const { voice, control } = loadFlags(file);
  if (!voice || !control) return;
  const revision = voiceRevision(file);
  const config = loadConfig(file);
  if (config.language !== 'en') return;
  const voiceDir =
    (deps.env ?? process.env).ECHAN_VOICE_DIR || path.join(deps.root ?? ROOT, 'src', 'voice');
  const generation = path.join(voiceDir, 'state', 'generation');
  const playback = playbackGeneration(generation);
  const check = () => {
    if (voiceRevision(file) !== revision || playbackGeneration(generation) !== playback)
      throw Error('Playback stopped or voice settings changed. Whisper cancelled.');
  };
  return { config, check };
}

/** @param {string[]} args @param {Deps} deps */
async function runSay(args, deps) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { cue: { type: 'string' }, wait: { type: 'boolean', default: false } },
  });
  if (positionals.length === 0) throw new UsageError('say takes the line to speak');
  /** @type {{ text: string, cue?: string | null, wait?: boolean }} */
  const body = { text: positionals.join(' ') };
  const whisper = pendingWhisper(body.text, deps);
  if (values.cue !== undefined) {
    if (values.cue === 'none') body.cue = null;
    else {
      // The running app is authoritative; without it, check the motion set on disk.
      const res = await unlessDown(call(deps, '/v1/cues'));
      if (res && res.status !== 200) return failed(deps, res);
      const names = res
        ? (res.json?.cues ?? []).map((/** @type {{ name: string }} */ c) => c.name)
        : motionCueNames(deps);
      // With no app and no motion set on disk there is nothing to check against.
      if (names.length > 0 && !names.includes(values.cue)) {
        deps.err(`Error: unknown cue "${values.cue}"\nFix: use one of: ${names.join(', ')}`);
        return 1;
      }
      body.cue = values.cue;
    }
  }
  if (values.wait) body.wait = true;
  if (whisper) {
    const line = (await import('../src/voice/say.js')).sayLine(body.text, whisper.config);
    if (line.ok && line.tag === '[囁き]') {
      whisper.check();
      await prepare(deps, 'en-whisper');
      return sendSpeech(deps, body, '/v1/say', whisper.check);
    }
  }
  return sendSpeech(deps, body, '/v1/say');
}

/** @param {Deps} deps @param {{text:string,cue?:string|null,wait?:boolean}} body @param {string} route
 * @param {()=>void} [beforePost] */
async function sendSpeech(deps, body, route, beforePost) {
  const timeoutMs = body.wait ? SAY_WAIT_MS : SAY_START_MS;
  const post = () => {
    beforePost?.();
    return call(deps, route, { json: body, daemon: true, timeoutMs });
  };
  let res = await unlessDown(post());
  if (res === undefined) {
    if (!(await startDaemonDetached(deps))) {
      deps.err('Error: the echan daemon did not start\nFix: echan daemon status');
      return 1;
    }
    res = await post();
  }
  if (res.status !== 200) return failed(deps, res);
  if (body.wait && res.json?.spoken === false) {
    deps.err('Error: the line was not spoken\nFix: echan voice status');
    return 1;
  }
  deps.out(body.wait ? 'say done' : 'say queued');
  return 0;
}

/** @param {string[]} args @param {Deps} deps */
async function runOff(args, deps) {
  if (args.length > 0) throw new UsageError('off takes no arguments');
  /** @type {unknown[]} */
  const failures = [];
  let exitCode = 0;
  /** @param {() => Promise<number> | number} step */
  const attempt = async (step) => {
    try {
      const code = await step();
      if (code !== 0) exitCode = code;
    } catch (error) {
      failures.push(error);
    }
  };
  // Best effort: clear both switches in one locked update, then keep stopping the rest even when
  // a step fails (a held config lock must not skip the app quit and playback stop requests).
  // The first failure is reported at the end.
  await attempt(() => {
    updateConfig(
      settingsFileOf(deps),
      (cur) => ({ ...cur, avatar: false, voice: false, control: false }),
      { ...deps.lockOptions, voiceIntent: true }
    );
    return 0;
  });
  await attempt(() => quitApp(deps));
  await attempt(() => stopPlayback(deps));
  await attempt(() => voiceCli(['off'], deps));
  await attempt(() => runDaemon(['stop'], deps));
  if (failures.length > 0) throw failures[0];
  return exitCode;
}

/** Path context for tests that inject an environment. @param {Deps} deps */
const cliCtx = (deps) => (deps.env ? { env: deps.env } : {});

/**
 * Asks a running app to load a model; undefined when no app is running. The app waits up to 20 s
 * for the new model and another 20 s for a rollback, so the request outlives that window.
 * @param {Deps} deps @param {{ name: string } | { reload: string }} json
 */
function askReload(deps, json) {
  return unlessDown(call(deps, '/v1/model', { json, timeoutMs: 45_000 }));
}

/**
 * Makes [name] the active model. A running app validates, loads, and saves it in config.json
 * (restoring the previous model on failure); with no app running, the CLI saves it itself.
 * @param {Deps} deps @param {string} name
 */
async function activateModel(deps, name) {
  const res = await askReload(deps, { name });
  if (res !== undefined) {
    if (res.status === 200) return;
    throw Object.assign(new Error(responseError(res)), { status: res.status });
  }
  selectModel(name, {
    ctx: cliCtx(deps),
    configFile: settingsFileOf(deps),
    lockOptions: deps.lockOptions,
  });
}

/** @param {string[]} args @param {Deps} deps */
async function runModel(args, deps) {
  if (args.length > 1) throw new UsageError('model takes zero or one name');
  const ctx = cliCtx(deps);
  const configFile = settingsFileOf(deps);
  const env = deps.env ?? process.env;
  if (args.length === 1) {
    const { dir } = resolveModel(args[0], { ctx });
    await activateModel(deps, args[0]);
    deps.out(`model: ${args[0]} (${dir})`);
    return 0;
  }
  const override = env.ECHAN_MODEL ? path.resolve(env.ECHAN_MODEL) : null;
  const choices = modelChoices({ ctx });
  if (override) {
    const match = choices.find((c) => samePath(c.dir, override));
    if (match) match.active = true;
    deps.out(`active: ${override} (ECHAN_MODEL override)`);
  } else {
    const name = configuredModelName(configFile);
    if (!validModelName(name)) {
      throw new Error(
        `invalid model name in config.json: ${JSON.stringify(name)}\nFix: echan model <name>`
      );
    }
    const match = choices.find((c) => c.name === name);
    if (match) match.active = true;
    deps.out(`active: ${name} (${match ? match.dir : 'not installed'})`);
  }
  if (choices.length === 0) {
    deps.out('no models installed (echan fetch, or echan import <model>)');
  }
  for (const c of choices) deps.out(`${c.active ? '* ' : '  '}${c.name}  ${c.summary}`);
  deps.out(`models folder: ${modelsDir(ctx)}`);
  return 0;
}

/** Name for an import target: a folder's single model3.json stem when there is one. @param {string} target */
function defaultImportName(target) {
  try {
    if (statSync(target).isDirectory()) return deriveModelName(locateModel3(target).model3Name);
  } catch {
    // not a folder or no single model3.json inside: fall back to the path name
  }
  return deriveModelName(target);
}

/** @param {string[]} args @param {Deps} deps */
async function runImport(args, deps) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      model3: { type: 'string' },
      name: { type: 'string' },
      out: { type: 'string' },
      force: { type: 'boolean', default: false },
    },
  });
  if (positionals.length !== 1) {
    throw new UsageError('import takes one viewer HTML, model folder, or model3.json path');
  }
  if (values.name !== undefined && values.out !== undefined) {
    throw new UsageError(
      '--name names the model in the models folder; do not combine it with --out'
    );
  }
  const target = positionals[0];
  const ctx = cliCtx(deps);
  /** @type {string | undefined} */
  let libraryName;
  /** @type {string} */
  let outDir;
  if (values.out !== undefined) {
    outDir = values.out;
  } else {
    const name = values.name ?? defaultImportName(target);
    if (!validModelName(name)) {
      throw new UsageError(
        `invalid model name "${name}": use a folder name without slashes or leading dots`
      );
    }
    if (name === BUILTIN_MODEL) {
      throw new UsageError('the model name "echan" is reserved for the built-in E-chan model');
    }
    libraryName = name;
    outDir = modelDirFor(name, ctx);
  }
  const cubism = !/\.html?$/i.test(target);
  if (cubism && values.model3) {
    throw new UsageError(
      '--model3 applies to viewer HTML imports only; pass the .model3.json path'
    );
  }
  let attempted = false;
  const name = libraryName;
  const options = {
    outDir,
    force: values.force,
    ...(name && {
      activate: async () => {
        attempted = true;
        await activateModel(deps, name);
      },
    }),
  };
  const pending = cubism
    ? (deps.importModel ?? importModel)({ modelPath: target, ...options })
    : (deps.importViewer ?? importViewer)({
        htmlPath: target,
        model3Path: values.model3,
        ...options,
      });
  const result = await pending.catch(async (error) => {
    // The app's rollback reload may also have failed if it was displaying the replaced folder.
    // At this point the importer has put the original files back.
    if (name && attempted && error?.status !== 400) {
      try {
        const response = await askReload(deps, { reload: name });
        if (response && response.status !== 200) failed(deps, response);
      } catch (rollback) {
        deps.err(`Could not reload the previous model: ${/** @type {Error} */ (rollback).message}`);
      }
    }
    throw error;
  });
  const { inventory } = result;
  for (const warning of /** @type {any} */ (result).report?.warnings ?? []) {
    deps.err(`Warning: ${warning}`);
  }
  const aliases = Object.keys(inventory.clipAliases).join(', ');
  let clipSummary = aliases;
  if (!clipSummary && !cubism) clipSummary = 'no clip names; pass --model3';
  else if (!clipSummary && inventory.clips.length === 0) clipSummary = 'no motions';
  else if (!clipSummary) {
    const shown = inventory.clips.slice(0, 3).join(', ');
    const rest = inventory.clips.length - 3;
    clipSummary = `ids: ${shown}${rest > 0 ? `, +${rest} more` : ''}`;
  }
  deps.out(
    `Imported into ${result.outDir}: ${inventory.parameters.length} parameters, ` +
      `${inventory.expressions.length} expressions, ${inventory.clips.length} clips (${clipSummary})`
  );
  if (libraryName) deps.out(`Active model: ${libraryName}`);
  return 0;
}

const CONTROL = [
  'cue',
  'state',
  'look',
  'text',
  'ui',
  'behaviors',
  'params',
  'release',
  'expression',
  'clip',
  'send',
];

/* c8 ignore next 6 -- reads the real stdin */
async function readStdin() {
  /** @type {Buffer[]} */
  const parts = [];
  for await (const part of process.stdin) parts.push(part);
  return Buffer.concat(parts).toString('utf8');
}

/**
 * Runs one CLI invocation and returns its exit code.
 * @param {string[]} argv
 * @param {Deps} [deps]
 */
export async function main(argv, deps = { out: console.log, err: console.error }) {
  const [name, ...rest] = argv;
  const command = name === undefined || name === '--help' || name === '-h' ? 'help' : name;
  /** @type {Record<string, (args: string[], deps: Deps) => Promise<number>>} */
  const commands = {
    ...QUERIES,
    import: runImport,
    model: runModel,
    avatar: runAvatar,
    bubble: runBubble,
    progress: runProgress,
    control: runControlMode,
    say: runSay,
    install: (args, d) => runInstall(args, d, 'install'),
    uninstall: (args, d) => runInstall(args, d, 'uninstall'),
    setup: runSetup,
    fetch: runFetch,
    'pack-model': runPackModel,
    voice: runVoice,
    daemon: runDaemon,
    companion: runCompanion,
    off: runOff,
    help: async (_args, d) => (d.out(USAGE), 0),
  };
  const run = CONTROL.includes(command)
    ? (/** @type {string[]} */ args, /** @type {Deps} */ d) => runControl(command, args, d)
    : Object.hasOwn(commands, command)
      ? commands[command]
      : undefined;
  if (!run) {
    deps.err(`Unknown command: ${command}\nFix: echan help`);
    return 2;
  }
  try {
    return await run(rest, deps);
  } catch (error) {
    if (error instanceof NotRunningError) {
      deps.err(error.message);
      return 3;
    }
    const message = /** @type {Error} */ (error).message;
    const usage =
      error instanceof UsageError ||
      /** @type {any} */ (error).code?.startsWith?.('ERR_PARSE_ARGS');
    deps.err(usage ? `${message}\nFix: echan help` : `Error: ${message}`);
    return usage ? 2 : 1;
  }
}

/* c8 ignore start -- process entry point */
const invoked = process.argv[1] && realpathSync(process.argv[1]);
if (invoked === fileURLToPath(import.meta.url)) {
  /** @param {string} question */
  const ask = async (question) => {
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(question);
    } finally {
      rl.close();
    }
  };
  const menu = process.send && process.argv[2] === 'voice';
  const controller = new AbortController();
  /** @type {((ok:boolean)=>void)|undefined} */
  let pending;
  const cancel = () => {
    controller.abort();
    pending?.(false);
  };
  /** @param {object} message */
  const sendMenu = (message) => {
    if (!process.connected || !process.send) return cancel();
    process.send(message, (error) => {
      if (error) cancel();
    });
  };
  if (menu) {
    process.on('disconnect', cancel);
    process.on('message', (msg) => {
      if (msg === 'cancel') cancel();
      else if (msg === 'continue') pending?.(true);
    });
  }
  /** @param {object} msg @returns {Promise<boolean>} */
  const askMenu = (msg) =>
    new Promise((resolve) => {
      controller.signal.throwIfAborted();
      pending = (ok) => {
        pending = undefined;
        resolve(ok);
      };
      sendMenu(msg);
    });
  process.exitCode = await main(process.argv.slice(2), {
    out: console.log,
    err: (message) => {
      if (menu) sendMenu({ type: 'error', text: message });
      else console.error(message);
    },
    setupUI: {
      ...(menu && {
        signal: controller.signal,
        ask: async (text) => ((await askMenu({ type: 'confirm', text })) ? 'y' : 'n'),
        report: (text) => sendMenu({ type: 'progress', text }),
        preview: async (pcm, rate) => {
          const { wavFile } = await import('../src/voice/voice.js');
          return askMenu({ type: 'sample', audio: wavFile(pcm, rate).toString('base64') });
        },
      }),
    },
    ...(process.stdin.isTTY && { ask }),
  });
  if (menu && process.connected) process.disconnect?.();
}
/* c8 ignore stop */
