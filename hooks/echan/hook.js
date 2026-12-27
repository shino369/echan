#!/usr/bin/env node
// The echan hook for every CLI and for kyoten: hands the event to the echan daemon and exits.
// `node hook.js --harness claude|codex|dsh|agy [--event stop|post_tool|pre_tool|approval|prompt]`, or under
// kyoten's dispatcher with its payload on stdin. Node builtins only, because kyoten copies this
// folder alone. Fail-open: it never blocks the CLI, and with the daemon down it starts it
// (detached) with the event in a private file instead of waiting for it. Silent, except that a
// prompt event prints a reminder of what E-chan can do while the avatar is on.
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_EVENT_BYTES = 2 * 1024 * 1024;
export const MAX_INPUT = 8 * 1024 * 1024;
const HARNESSES = ['claude', 'codex', 'dsh', 'agy'];
const EVENTS = ['stop', 'post_tool', 'pre_tool', 'approval'];
const AUTH_TOKEN_RE = /^[0-9a-f]{64}$/;

/** @param {string[]} argv @param {string} name */
const flag = (argv, name) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};

/** Best-effort OS username when USERNAME is not in the environment. */
function osUsername() {
  /* c8 ignore next 5 -- fallback when USERNAME is absent */
  try {
    return os.userInfo().username;
  } catch {
    return undefined;
  }
}

/** Reads the per-user 256-bit auth token from `dir/auth.token`, or null. @param {string} dir */
export function readAuthToken(dir) {
  try {
    const text = readFileSync(path.join(dir, 'auth.token'), 'utf8').trim();
    return AUTH_TOKEN_RE.test(text) ? text : null;
  } catch {
    return null;
  }
}

/**
 * The per-user data folder; the same rule as echan src/shared/paths.js (a test keeps them equal).
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string }} [ctx]
 */
export function dataDir({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
} = {}) {
  if (env.ECHAN_HOME) return path.resolve(env.ECHAN_HOME);
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'echan');
  if (platform === 'win32') {
    return path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'echan');
  }
  return path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'echan');
}

/**
 * The daemon's endpoint; the same rule as echan src/shared/paths.js daemonSocketPath.
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string, user?: string, token?: string | null }} [ctx]
 */
export function daemonSocket(ctx = {}) {
  const env = ctx.env ?? process.env;
  if ((ctx.platform ?? process.platform) === 'win32') {
    const rawUser =
      ctx.user ??
      env.USERNAME ??
      (!ctx.env || ctx.env === process.env ? osUsername() : undefined) ??
      'user';
    const user = rawUser.replace(/[^A-Za-z0-9_.-]/g, '_');
    let suffix = '';
    if (env.ECHAN_HOME) {
      let h = 2166136261;
      for (const c of path.resolve(env.ECHAN_HOME))
        h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
      suffix = '-' + h.toString(16);
    }
    const tokenSuffix =
      typeof ctx.token === 'string' && AUTH_TOKEN_RE.test(ctx.token)
        ? '-' + ctx.token.slice(0, 12)
        : '';
    return `\\\\.\\pipe\\echan-${user}${suffix}${tokenSuffix}-d`;
  }
  return path.join(dataDir(ctx), 'daemon.sock');
}

/** @param {unknown} v @returns {v is Record<string, any>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The voice, avatar, and control switches in <data>/config.json; each off unless true. @param {string} dir */
export function switches(dir) {
  try {
    const data = JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8'));
    const direct =
      data?.tts?.language === 'en' ||
      data?.tts?.language === 'zh' ||
      (data?.tts?.language === undefined && data?.tts?.english === true);
    if (isObject(data))
      return {
        voice: data.voice === true,
        avatar: data.avatar === true,
        control: data.control === true,
        ...(data.progress === true && data.voice === true && { voiceProgress: true }),
        ...(direct && data.voice === true && !data.control && { warm: true }),
        ...(direct || data.tts?.style === null || (!data.voice && data.bubble === false)
          ? { noWriter: true }
          : {}),
      };
  } catch {
    // missing or not JSON: both off
  }
  return { voice: false, avatar: false, control: false };
}

/** @param {NodeJS.ProcessEnv} env */
export function deepSeekShell(env) {
  return (
    env.KYOTEN_AGENT === 'dscc' ||
    /^https:\/\/api\.deepseek\.com(?::443)?(?:\/|$)/i.test(env.ANTHROPIC_BASE_URL ?? '')
  );
}

/** @param {Record<string, any>} object @param {string[]} keys @param {number} max */
function pick(object, keys, max) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const key of keys) {
    const value = object[key];
    if (typeof value === 'string') out[key] = value.slice(0, max);
    else if (Array.isArray(value))
      out[key] = value.slice(0, 50).map((v) => String(v).slice(0, max));
    else if (value !== undefined && (typeof value !== 'object' || value === null)) out[key] = value;
  }
  return out;
}

/**
 * Drops what the daemon never reads (file contents, command output), so a large tool result
 * stays a small event: tool status and the command or path are kept.
 * @param {Record<string, any>} raw
 */
function slimRaw(raw) {
  const out = { ...raw };
  if (isObject(raw.tool_response)) {
    out.tool_response = pick(
      raw.tool_response,
      ['is_error', 'success', 'exit_code', 'exitCode', 'interrupted'],
      0
    );
  } else if (raw.tool_response !== undefined) {
    delete out.tool_response;
  }
  if (isObject(raw.tool_input)) {
    out.tool_input = pick(raw.tool_input, ['command', 'file_path', 'notebook_path', 'path'], 1000);
  }
  if (isObject(raw.toolCall)) {
    out.toolCall = {
      name: raw.toolCall.name,
      ...(isObject(raw.toolCall.args) && {
        args: pick(
          raw.toolCall.args,
          ['CommandLine', 'command', 'Path', 'TargetFile', 'AbsolutePath'],
          1000
        ),
      }),
    };
  }
  if (typeof raw.error === 'string') out.error = raw.error.slice(0, 500);
  return out;
}

/**
 * What goes to the daemon: kyoten's payload (with its `raw` slimmed) or a CLI's own payload with
 * the harness and event the installer put on the command line.
 * @param {unknown} payload @param {string[]} argv
 */
export function envelope(payload, argv) {
  if (!isObject(payload)) return null;
  const harness = flag(argv, '--harness');
  const event = flag(argv, '--event');
  const kyoten = isObject(payload.raw) && typeof payload.event === 'string';
  return {
    harness: HARNESSES.includes(harness ?? '') ? harness : 'claude',
    ...(EVENTS.includes(event ?? '') && { event }),
    payload: kyoten ? { ...payload, raw: slimRaw(payload.raw) } : slimRaw(payload),
  };
}

/**
 * Posts the event: 'ok', 'down' (nobody listens), or 'failed' (slow or refused).
 * @param {string} socketPath @param {unknown} body @param {number} timeoutMs @param {string | null} [token]
 * @returns {Promise<'ok' | 'down' | 'failed'>}
 */
export function post(socketPath, body, timeoutMs, token = null) {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(body));
    /** @type {Record<string, string | number>} */
    const headers = { 'content-type': 'application/json', 'content-length': data.length };
    if (token) headers.authorization = `Bearer ${token}`;
    const req = http.request(
      {
        socketPath,
        path: '/v1/event',
        method: 'POST',
        agent: false,
        headers,
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode === 200 ? 'ok' : 'failed'));
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', (error) => {
      const code = /** @type {NodeJS.ErrnoException} */ (error).code;
      resolve(code === 'ENOENT' || code === 'ECONNREFUSED' ? 'down' : 'failed');
    });
    req.end(data);
  });
}

/** A regular file owned by this user that no one else can write, as its real path; else null. @param {string} file */
function ownFile(file) {
  try {
    const real = realpathSync(file);
    const stat = statSync(real);
    if (!stat.isFile()) return null;
    // `echan setup` drops these bits when a umask 0002 clone has them.
    /* c8 ignore next 2 -- Windows has no uid or mode bits */
    if (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || stat.mode & 0o022))
      return null;
    return real;
  } catch {
    return null;
  }
}

/** A regular file as its real path (user data such as a model's motions.json); else null. @param {string} file */
function userFile(file) {
  try {
    const real = realpathSync(file);
    return statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

/**
 * A file of the echan clone: the clone this hook sits in, else the clone `echan setup` recorded
 * in <data>/install.json (the kyoten plugin copy). Only files owned by this user and writable by
 * no one else, as real paths; null otherwise.
 * @param {string} hookDir @param {string} dir the data folder @param {string[]} parts
 */
export function cloneFile(hookDir, dir, ...parts) {
  const local = ownFile(path.resolve(hookDir, '..', '..', ...parts));
  if (local) return local;
  const record = ownFile(path.join(dir, 'install.json'));
  if (!record) return null;
  try {
    const { clone } = JSON.parse(readFileSync(record, 'utf8'));
    if (typeof clone !== 'string' || !path.isAbsolute(clone)) return null;
    return ownFile(path.join(clone, ...parts));
  } catch {
    return null;
  }
}

/** The daemon to start. @param {string} hookDir @param {string} dir */
export const daemonEntry = (hookDir, dir) => cloneFile(hookDir, dir, 'src', 'daemon', 'main.js');

/** At most this many names of one kind go into the reminder. */
const MAX_NAMES = 60;
/**
 * A name the reminder may show: one plain word. The motion set can come with a downloaded model,
 * and the reminder is context the agent trusts, so a name with spaces, quotes, or line breaks
 * (room for an instruction) is left out.
 */
const PLAIN_NAME = /^[\p{L}\p{N}_.-]{1,40}$/u;
/** The cue list and the state list each stay within this many characters. */
const LIST_CHARS = 800;
/** As many items as fit in LIST_CHARS, joined. @param {string[]} items @param {string} sep */
function fit(items, sep) {
  let out = '';
  for (const item of items) {
    const next = out ? out + sep + item : item;
    if (next.length > LIST_CHARS) break;
    out = next;
  }
  return out;
}
/** @param {unknown} v */
const names = (v) =>
  isObject(v)
    ? Object.keys(v)
        .filter((k) => PLAIN_NAME.test(k))
        .slice(0, MAX_NAMES)
    : [];

/**
 * The line that tells the agent what it can make E-chan do, from her motion set.
 * @param {unknown} motions the parsed motions.json, or null @param {string} cli how to run the CLI
 * @param {{ voice: boolean, control: boolean }} [on]
 */
export function reminder(motions, cli, on = { voice: false, control: false }) {
  const set = isObject(motions) ? motions : {};
  const cues = fit(names(set.cues), ' ');
  const states = isObject(set.states)
    ? Object.entries(set.states)
        .filter(([group, s]) => PLAIN_NAME.test(group) && isObject(s) && isObject(s.options))
        .map(([group, s]) => [group, names(s.options)])
        .filter(([, options]) => options.length)
        .slice(0, MAX_NAMES)
        .map(([group, options]) => `${group}=${/** @type {string[]} */ (options).join('|')}`)
    : [];
  const stateList = fit(states, ' ');
  return [
    `[E-chan] Her desktop avatar is on and voice is ${on.voice ? 'on' : 'off'}. ${on.control ? 'Use' : 'React to your work with'} ${cli} <command> (echan skill).`,
    on.control
      ? 'Full control is on. Automatic speech and cues are paused. For readings follow the asmr skill.'
      : 'Full control mode is available. For requested speech or ASMR, read the asmr skill and run control on to pause automatic speech and cues.',
    'With voice on, run say --wait "[囁き]おやすみ。" per line. Wait for say done. Run control off when finished or on error.',
    cues ? `cue <name> [--for <s>]: ${cues}.` : 'cue <name> [--for <s>].',
    ...(stateList ? [`state <group>=<option>: ${stateList}.`] : []),
    'text "<line>" shows a line in her bubble; params <Id>=<value> poses any rig parameter;',
    'cues and rig list them.',
  ].join(' ');
}

/** The model name in config.json when it is a safe folder name, else `echan`. @param {string} dir */
function configuredModelName(dir) {
  try {
    const data = JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8'));
    const name = isObject(data) ? data.model : undefined;
    if (
      typeof name === 'string' &&
      name.length > 0 &&
      name.length <= 80 &&
      name === name.trim() &&
      name !== '.' &&
      name !== '..' &&
      !name.startsWith('.') &&
      !name.endsWith('.') &&
      !/[\\/<>:"|?*]/.test(name) &&
      !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name) &&
      !Array.from(name).some((ch) => ch.charCodeAt(0) < 0x20)
    )
      return name;
  } catch {
    // missing or not JSON: the built-in model
  }
  return 'echan';
}

/** The motion set she plays: the model's own, else the clone's; null when neither reads. @param {string} hookDir @param {string} dir @param {NodeJS.ProcessEnv} env */
function motionSet(hookDir, dir, env) {
  const name = configuredModelName(dir);
  const model = env.ECHAN_MODEL
    ? path.resolve(env.ECHAN_MODEL)
    : name === 'echan'
      ? path.join(dir, 'model')
      : path.join(dir, 'models', 'avatars', name);
  for (const file of [
    userFile(path.join(model, 'motions.json')),
    cloneFile(hookDir, dir, 'motions.json'),
  ]) {
    if (!file) continue;
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      // try the next one
    }
  }
  return null;
}

/**
 * The prompt event: the reminder as the CLI's extra context, printed only while the avatar is on.
 * agy runs PreInvocation before every model call, so only a turn's first one answers.
 * @param {string} harness @param {unknown} payload @param {string} hookDir @param {string} dir
 * @param {NodeJS.ProcessEnv} env
 * @param {ReturnType<typeof switches>} [on]
 */
export function promptContext(harness, payload, hookDir, dir, env, on) {
  if (harness === 'agy' && isObject(payload) && typeof payload.invocationNum === 'number') {
    if (payload.invocationNum !== 0) return null;
  }
  const cliFile = cloneFile(hookDir, dir, 'cli', 'echan.js');
  const safeCli = cliFile && !/[\r\n\0"`$%]/.test(cliFile) ? `node "${cliFile}"` : 'echan';
  const text = reminder(motionSet(hookDir, dir, env), safeCli, on);
  return harness === 'agy'
    ? { injectSteps: [{ systemMessage: { systemMessage: text } }] }
    : { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } };
}

/**
 * Leaves the event in a private file in the data folder and starts the daemon with it.
 * @param {string} entry @param {unknown} body @param {string} dir
 * @param {typeof nodeSpawn} [spawn]
 */
export function startDaemon(entry, body, dir, spawn = nodeSpawn, acknowledge = false) {
  const data = JSON.stringify(body);
  if (Buffer.byteLength(data) > MAX_EVENT_BYTES) return null;
  const env = { ...process.env };
  // The helper starts in the data folder and runs CLI calls from a temporary directory.
  if (env.ECHAN_HOME) env.ECHAN_HOME = dir;
  if (env.DSH_HOME) env.DSH_HOME = path.resolve(env.DSH_HOME);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `event-${randomUUID()}.json`);
  writeFileSync(file, data, { mode: 0o600 });
  const child = spawn(process.execPath, [entry, '--event', file], {
    cwd: dir,
    env,
    detached: true,
    stdio: acknowledge ? ['ignore', 'ignore', 'ignore', 'ipc'] : 'ignore',
    windowsHide: true,
  });
  child.on('error', () => {});
  child.unref();
  return child;
}

/** The payload JSON, or null when it is missing, too large, or not JSON. @param {AsyncIterable<Buffer | string>} stdin */
export async function readInput(stdin) {
  /** @type {Buffer[]} */
  const parts = [];
  let size = 0;
  for await (const part of stdin) {
    const buffer = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += buffer.length;
    if (size > MAX_INPUT) return null;
    parts.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * @param {{
 *   argv: string[], env: NodeJS.ProcessEnv, stdin: AsyncIterable<Buffer | string>,
 *   hookDir?: string, spawn?: typeof nodeSpawn, timeoutMs?: number,
 *   write?: (text: string) => void,
 * }} io
 * @returns {Promise<'off' | 'skipped' | 'ok' | 'started' | 'failed' | 'down' | 'context'>}
 */
export async function main({
  argv,
  env,
  stdin,
  hookDir = path.dirname(fileURLToPath(import.meta.url)),
  spawn,
  timeoutMs = 800,
  write = (text) => process.stdout.write(text),
}) {
  // The writer and tagger run a nested agent CLI with this set; its own hooks must stay quiet.
  if (env.KYOTEN_VOICE_TAGGER === '1') return 'skipped';
  const dir = dataDir({ env });
  const on = switches(dir);
  // Start loading only the selected conversation voice. Never forward
  // prompt text, the harness or the session to the background service.
  const warm = async () => {
    if (!on.warm) return;
    try {
      await deliver(
        { event: 'warmup', payload: {} },
        { dir, env, hookDir, timeoutMs: Math.min(timeoutMs, 150), spawn, on }
      );
    } catch {
      /* A warmup failure must not suppress the prompt reminder. */
    }
  };
  if (flag(argv, '--event') === 'prompt') {
    await warm();
    if (!on.avatar) return 'off';
    const harness = flag(argv, '--harness') ?? 'claude';
    const output = promptContext(harness, await readInput(stdin), hookDir, dir, env, on);
    if (!output) return 'skipped';
    write(JSON.stringify(output));
    return 'context';
  }
  if (!on.voice && !on.avatar) return 'off';
  const payload = await readInput(stdin);
  // kyoten's prompt event: the dispatcher formats the context for each CLI (and picks agy's turn).
  if (isObject(payload) && payload.event === 'prompt' && isObject(payload.raw)) {
    await warm();
    if (!on.avatar) return 'off';
    const context = reminder(motionSet(hookDir, dir, env), 'pnpm plugin run echan', on);
    write(JSON.stringify({ context }));
    return 'context';
  }
  // Full control mode: the agent drives voice, bubble, and avatar itself (echan say/cue/text).
  if (on.control) return 'skipped';
  const body = envelope(payload, argv);
  if (!body) return 'skipped';
  return deliver(body, { dir, env, hookDir, timeoutMs, spawn, on });
}

/**
 * Shared transport for shell hooks and the native DSH observer.
 * @param {{harness?:string,event?:string,payload:Record<string,any>}} body
 * @param {{dir:string,env:NodeJS.ProcessEnv,on:ReturnType<typeof switches>,hookDir?:string,timeoutMs?:number,spawn?:typeof nodeSpawn}} io
 * @returns {Promise<'ok'|'down'|'failed'|'started'|'skipped'>}
 */
export async function deliver(
  body,
  { dir, env, on, hookDir = path.dirname(fileURLToPath(import.meta.url)), timeoutMs = 800, spawn }
) {
  // Full control mode: the agent drives voice, bubble, and avatar itself (echan say/cue/text).
  if (on.control) return 'skipped';
  const { payload } = body;
  const dispatched = isObject(payload.raw) && typeof payload.event === 'string';
  const source = dispatched ? payload.harness : body.harness;
  const event = dispatched
    ? payload.event
    : (body.event ?? payload.hook_event_name ?? payload.hookEventName);
  if (source === 'claude' && deepSeekShell(env)) Object.assign(body, { dscc: true });
  const progress = ['post_tool', 'PostToolUse', 'PostInvocation'].includes(event);
  const stop =
    ['stop', 'Stop'].includes(event) ||
    (source === 'agy' && !progress && !['pre_tool', 'PreInvocation', 'PreToolUse'].includes(event));
  // A detached helper keeps this event's PATH even when playback is already running.
  if (!on.noWriter && (stop || (progress && on.voiceProgress))) {
    const entry = daemonEntry(hookDir, dir);
    if (entry) {
      const child = startDaemon(entry, body, dir, spawn, progress);
      if (!child) return 'failed';
      // Codex can append another item as soon as the hook returns. Wait for
      // the daemon to capture progress, never for generation or playback.
      if (child.connected)
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            if (child.connected) child.disconnect();
            resolve(undefined);
          }, timeoutMs);
          child.once('disconnect', () => {
            clearTimeout(timer);
            resolve(undefined);
          });
        });
      return 'started';
    }
  }
  const token = readAuthToken(dir);
  // On Windows, never post unredacted events to a predictable unauthenticated pipe before auth.token exists.
  const sent =
    process.platform === 'win32' && !token
      ? 'down'
      : await post(daemonSocket({ env, token }), body, timeoutMs, token);
  if (sent !== 'down') return sent;
  const entry = daemonEntry(hookDir, dir);
  if (!entry) return 'down';
  return startDaemon(entry, body, dir, spawn) ? 'started' : 'failed';
}

/* c8 ignore start -- process entry point */
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const argv = process.argv.slice(2);
  const agyDirect = flag(argv, '--harness') === 'agy';
  main({ argv, env: process.env, stdin: process.stdin })
    .catch(() => 'failed')
    .then((status) => {
      // agy reads a JSON answer from every hook it runs itself (kyoten's dispatcher answers for it).
      if (agyDirect && status !== 'context') process.stdout.write('{}');
      // Exit once stdout is flushed: pipes are asynchronous on macOS.
      process.stdout.write('', () => process.exit(0));
    });
}
/* c8 ignore stop */
