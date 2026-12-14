#!/usr/bin/env node
// echan: the one client for the E-chan desktop app. Hooks, kyoten-voice, and agents all use it.
import { spawn as nodeSpawn } from 'node:child_process';
import { realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import path from 'node:path';
import { NotRunningError, request } from '../src/shared/client.js';
import {
  daemonSocketPath,
  installPath,
  modelDir,
  settingsPath,
  socketPath,
} from '../src/shared/paths.js';
import { setSwitch } from '../src/shared/settings.js';
import { saveJson } from '../src/shared/store.js';
import { importViewer } from '../src/tools/import-viewer.js';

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

Voice
  play-pcm --rate <Hz>            Play s16le mono PCM from stdin through her, with lip sync
                                  (kyoten-voice player); plays with ffplay when the app is closed
  chunk                           Forward one kyoten-voice chunk event (JSON on stdin): the
                                  dialogue box line and the tag's cue, timed to the audio

Voice (spoken replies; the engine runs locally)
  voice on                        Turn voice on and start the engine (also records this clone
                                  for hooks copied out of it, such as the kyoten plugin)
  voice off                       Turn voice off, stop speaking, and stop the engine
  voice <command…>                Any engine command: status, setup, model, voice, import, asr,
                                  say, … (node src/voice/voice.js help lists them)
  daemon status|stop              The background process that speaks: show it, or stop it

Setup
  import <viewer.html> [--model3 <model3.json>] [--out <dir>] [--force]
      Extract a live2d-from-image single-file viewer into the app's model folder

Exit codes: 0 done, 1 refused or failed (with a Fix line), 2 usage error, 3 app not running.`;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @typedef {{
 *   out: (s: string) => void, err: (s: string) => void,
 *   settingsFile?: string, installFile?: string, daemonSocket?: string, root?: string,
 *   importViewer?: typeof importViewer, request?: typeof request, socketPath?: string,
 *   readStdin?: () => Promise<string>, writeFile?: (file: string, data: Buffer) => void,
 *   stdin?: NodeJS.ReadableStream, spawn?: typeof nodeSpawn, env?: NodeJS.ProcessEnv,
 *   onSignal?: (name: NodeJS.Signals, handler: () => void) => void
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

/** @param {Deps} deps */
const transport = (deps) => ({
  call: deps.request ?? request,
  socketPath: deps.socketPath ?? socketPath(),
});

/** @param {Deps} deps @param {{ status: number, json?: any }} res */
function failed(deps, res) {
  const json = res.json ?? {};
  deps.err(`Error: ${json.error ?? `HTTP ${res.status}`}${json.fix ? `\nFix: ${json.fix}` : ''}`);
  return 1;
}

/** @param {string} name @param {string[]} args @param {Deps} deps */
async function runControl(name, args, deps) {
  const command = await toCommand(name, args, deps.readStdin ?? readStdin);
  const { call, socketPath: sp } = transport(deps);
  const res = await call({ socketPath: sp, method: 'POST', path: '/v1/command', json: command });
  if (res.status !== 200) return failed(deps, res);
  for (const note of res.json.notes ?? []) deps.out(`note: ${note}`);
  deps.out(`ok (cue: ${res.json.cue})`);
  return 0;
}

/** @param {string} path @param {Deps} deps */
async function get(path, deps) {
  const { call, socketPath: sp } = transport(deps);
  return call({ socketPath: sp, path });
}

/** @type {Record<string, (args: string[], deps: Deps) => Promise<number>>} */
const QUERIES = {
  async status(_args, deps) {
    const res = await get('/v1/state', deps);
    if (res.status !== 200) return failed(deps, res);
    deps.out(JSON.stringify(res.json, null, 2));
    return 0;
  },
  async rig(_args, deps) {
    const res = await get('/v1/rig', deps);
    if (res.status !== 200) return failed(deps, res);
    deps.out(JSON.stringify(res.json, null, 2));
    return 0;
  },
  async cues(_args, deps) {
    const res = await get('/v1/cues', deps);
    if (res.status !== 200) return failed(deps, res);
    for (const c of res.json.cues) {
      deps.out(`${c.name.padEnd(10)} ${c.description}${c.duration ? ` (${c.duration} s)` : ''}`);
    }
    return 0;
  },
  async ping(_args, deps) {
    const res = await get('/v1/health', deps);
    if (res.status !== 200) return failed(deps, res);
    deps.out(`E-chan ${res.json.version} is running (pid ${res.json.pid})`);
    return 0;
  },
  async snapshot(args, deps) {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { scale: { type: 'string' } },
    });
    if (positionals.length !== 1) throw new UsageError('snapshot takes the output PNG path');
    const scale = number(values.scale, '--scale') ?? 1;
    const res = await get(`/v1/snapshot?scale=${scale}`, deps);
    if (res.status !== 200) return failed(deps, res);
    (deps.writeFile ?? writeFileSync)(positionals[0], /** @type {Buffer} */ (res.body));
    deps.out(`Saved ${positionals[0]}`);
    return 0;
  },
};

/** kyoten-voice's own player arguments, used when the app is not running. @param {number} rate */
export const ffplayArgs = (rate) => [
  '-loglevel',
  'error',
  '-nodisp',
  '-autoexit',
  '-f',
  's16le',
  '-ar',
  String(rate),
  '-ch_layout',
  'mono',
  '-i',
  '-',
];

/** @param {string[]} _args @param {Deps} deps */
async function runChunk(_args, deps) {
  const input = await (deps.readStdin ?? readStdin)();
  let json;
  try {
    json = JSON.parse(input);
  } catch {
    throw new UsageError('chunk reads one JSON line on stdin (kyoten-voice onChunk)');
  }
  const { call, socketPath: sp } = transport(deps);
  const res = await call({ socketPath: sp, method: 'POST', path: '/v1/chunk', json });
  return res.status === 200 ? 0 : failed(deps, res);
}

/** @param {string[]} args @param {Deps} deps */
async function runPlayPcm(args, deps) {
  const { values } = parseArgs({ args, options: { rate: { type: 'string' } } });
  const rate = Number(values.rate);
  if (!Number.isInteger(rate) || rate < 8000 || rate > 96000)
    throw new UsageError('play-pcm needs --rate <Hz> from 8000 to 96000, e.g. --rate 44100');
  /* c8 ignore next -- the real stdin */
  const stdin = deps.stdin ?? process.stdin;
  const { call, socketPath: sp } = transport(deps);
  // kyoten-voice names the stream so its chunk events find it.
  /* c8 ignore next -- the real environment */
  const generation = (deps.env ?? process.env).KYOTEN_VOICE_GENERATION;
  const query = new URLSearchParams({ rate: String(rate) });
  if (generation) query.set('generation', generation);
  try {
    const res = await call({
      socketPath: sp,
      path: `/v1/audio?${query}`,
      method: 'POST',
      stream: stdin,
    });
    return res.status === 200 ? 0 : failed(deps, res);
  } catch (error) {
    if (!(error instanceof NotRunningError)) throw error;
    return ffplay(rate, deps);
  }
}

/**
 * Plays stdin with ffplay (stdin is handed over unread). A kill from kyoten-voice stops ffplay too.
 * @param {number} rate @param {Deps} deps @returns {Promise<number>}
 */
function ffplay(rate, deps) {
  /* c8 ignore next 2 -- the real process */
  const spawn = deps.spawn ?? nodeSpawn;
  const onSignal = deps.onSignal ?? ((name, handler) => process.once(name, handler));
  return new Promise((resolve) => {
    const child = spawn('ffplay', ffplayArgs(rate), { stdio: ['inherit', 'ignore', 'inherit'] });
    for (const name of /** @type {NodeJS.Signals[]} */ (['SIGTERM', 'SIGINT']))
      onSignal(name, () => child.kill(name));
    child.once('error', (error) => {
      deps.err(
        `Error: could not start ffplay (${error.message})\nFix: install ffmpeg (brew install ffmpeg) or start E-chan`
      );
      resolve(1);
    });
    child.once('close', (code) => resolve(code === 0 ? 0 : 1));
  });
}

/**
 * Runs src/voice/voice.js (kyoten-voice's engine CLI) with the arguments, in this terminal.
 * @param {string[]} args @param {Deps} deps @returns {Promise<number>}
 */
function voiceCli(args, deps) {
  /* c8 ignore next -- the real spawn */
  const spawn = deps.spawn ?? nodeSpawn;
  const script = path.join(deps.root ?? ROOT, 'src', 'voice', 'voice.js');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: 'inherit' });
    child.once('error', () => resolve(1));
    child.once('close', (code) => resolve(code ?? 1));
  });
}

/** @param {string[]} args @param {Deps} deps */
async function runVoice(args, deps) {
  const [sub] = args;
  if (sub === undefined) throw new UsageError('voice takes on, off, or an engine command');
  if (sub !== 'on' && sub !== 'off') return voiceCli(args, deps);
  const on = sub === 'on';
  setSwitch(deps.settingsFile ?? settingsPath(), 'voice', on);
  if (on) {
    saveJson(deps.installFile ?? installPath(), { schema: 1, clone: deps.root ?? ROOT });
  } else {
    await daemonCall('/v1/stop', 'POST', deps).catch((error) => {
      if (!(error instanceof NotRunningError)) throw error;
    });
  }
  deps.out(`voice ${sub}`);
  return voiceCli([sub], deps);
}

/** @param {string} route @param {'GET' | 'POST'} method @param {Deps} deps */
function daemonCall(route, method, deps) {
  const call = deps.request ?? request;
  return call({
    socketPath: deps.daemonSocket ?? daemonSocketPath(),
    path: route,
    method,
    ...(method === 'POST' && { json: {} }),
  });
}

/** @param {string[]} args @param {Deps} deps */
async function runDaemon(args, deps) {
  const [sub] = args;
  if (sub !== 'status' && sub !== 'stop') throw new UsageError('daemon takes status or stop');
  try {
    const res = await daemonCall(
      sub === 'status' ? '/v1/status' : '/v1/exit',
      sub === 'status' ? 'GET' : 'POST',
      deps
    );
    if (res.status !== 200) return failed(deps, res);
    deps.out(sub === 'status' ? JSON.stringify(res.json, null, 2) : 'daemon stopped');
    return 0;
  } catch (error) {
    if (!(error instanceof NotRunningError)) throw error;
    deps.out('daemon is not running (a hook starts it when voice or avatar is on)');
    return sub === 'status' ? 3 : 0;
  }
}

/** @param {string[]} args @param {Deps} deps */
async function runImport(args, deps) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      model3: { type: 'string' },
      out: { type: 'string' },
      force: { type: 'boolean', default: false },
    },
  });
  if (positionals.length !== 1) throw new UsageError('import takes one viewer HTML path');
  const result = await (deps.importViewer ?? importViewer)({
    htmlPath: positionals[0],
    outDir: values.out ?? modelDir(),
    model3Path: values.model3,
    force: values.force,
  });
  const { inventory } = result;
  deps.out(
    `Imported into ${result.outDir}: ${inventory.parameters.length} parameters, ` +
      `${inventory.expressions.length} expressions, ${inventory.clips.length} clips ` +
      `(${Object.keys(inventory.clipAliases).join(', ') || 'no clip names; pass --model3'})`
  );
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
    'play-pcm': runPlayPcm,
    chunk: runChunk,
    voice: runVoice,
    daemon: runDaemon,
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
  process.exitCode = await main(process.argv.slice(2));
}
/* c8 ignore stop */
