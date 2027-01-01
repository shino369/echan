#!/usr/bin/env node
// The daemon process: `node src/daemon/main.js [--event <file>]`. The hook starts it (detached)
// with the event that found it down; it exits after 30 min idle, on SIGTERM, or on POST /v1/exit.
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deepSeekShell, post } from '../../hooks/echan/hook.js';
import { startWriter } from '../voice/writer.js';
import { write } from '../voice/spoken.js';
import { tagAgent } from '../voice/tag.js';
import { dshRoute } from '../voice/dsh.js';
import { toHookInput } from './events.js';
import { request } from '../shared/client.js';
import { AlreadyRunningError } from '../shared/listen.js';
import {
  companionSocketPath,
  daemonLogPath,
  daemonSocketPath,
  dataDir,
  ensureAuthToken,
  settingsPath,
  socketPath as appSocketPath,
  statePath,
} from '../shared/paths.js';
import { loadFlags, migrateLegacyConfigSafely } from '../shared/config.js';
import { loadConfig } from '../voice/config.js';
import { speakJob } from '../voice/say.js';
import { engineUp } from '../voice/voice.js';
import { createDaemon, MAX_EVENT_BYTES, startDaemonServer } from './daemon.js';
import { DEFAULT_COMPANION_POLICY } from './companion.js';
import { loadCompanionPolicy } from './companion-store.js';
import { createCompanionIpcClient } from '../../companion/bridge/ipc.js';
import { appClient, startApp } from './app.js';
import { startEngineCli } from './engine.js';
import { appSink, playerSink } from './sinks.js';

// ECHAN_VOICE_DIR points at another voice folder (its config.json); tests use it.
const VOICE_DIR =
  process.env.ECHAN_VOICE_DIR ?? fileURLToPath(new URL('../voice/', import.meta.url));
export const MAX_LOG_BYTES = 1024 * 1024;
/**
 * Reads and removes the event file the hook left, only when it sits in the data folder, belongs
 * to this user, and no one else can read it. Null otherwise.
 * @param {string | undefined} file @param {string} dir the data folder
 * @returns {unknown}
 */
export function takeEventFile(file, dir) {
  if (!file || path.dirname(path.resolve(file)) !== path.resolve(dir)) return null;
  if (!/^event-[\w-]+\.json$/.test(path.basename(file))) return null;
  try {
    const stat = lstatSync(file);
    /* c8 ignore next 2 -- Windows has no uid or mode bits */
    const own =
      process.platform === 'win32' || (stat.uid === process.getuid?.() && !(stat.mode & 0o077));
    if (!stat.isFile() || !own || stat.size > MAX_EVENT_BYTES) return null;
    const text = readFileSync(file, 'utf8');
    unlinkSync(file);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * A logger that appends timestamped lines and keeps one previous file (`.1`) past the limit.
 * @param {string} file @param {number} [maxBytes]
 */
export function fileLog(file, maxBytes = MAX_LOG_BYTES) {
  /** @param {string} line */
  return (line) => {
    try {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      try {
        if (statSync(file).size > maxBytes) renameSync(file, `${file}.1`);
      } catch {
        // no log yet
      }
      appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
    } catch {
      // logging never stops the daemon
    }
  };
}

/* c8 ignore start -- process entry point; covered by test/daemon/process.test.js */
async function main() {
  const argv = process.argv.slice(2);
  const at = argv.indexOf('--event');
  const dir = dataDir();
  const first = takeEventFile(at >= 0 ? argv[at + 1] : undefined, dir);
  const log = fileLog(daemonLogPath());
  const token = ensureAuthToken(dir);
  const socketPath = daemonSocketPath({ token });
  const appSock = appSocketPath({ token });
  /** @type {(() => Promise<unknown>) | null} */
  let closeServer = null;
  const shutdown = async () => {
    daemon.close();
    await closeServer?.();
    process.exit(0);
  };
  const configFile = settingsPath();
  const dsccEnv = deepSeekShell(process.env) ? { ...process.env } : undefined;
  if (dsccEnv) {
    // Never let DSCC's provider overrides become defaults for future
    // Claude events, or pass them to the avatar, player or TTS engine.
    for (const key of Object.keys(process.env)) {
      if (/^(ANTHROPIC_|DEEPSEEK_API_KEY$|CLAUDE_CODE_|KYOTEN_AGENT$|API_TIMEOUT_MS$)/i.test(key))
        delete process.env[key];
    }
  }
  // A helper can hand off to an existing daemon and return before daemon startup.
  await migrateLegacyConfigSafely(configFile, {
    legacyVoiceFile: path.join(VOICE_DIR, 'config.json'),
    stateFile: statePath(),
  });
  const input = toHookInput(first);
  if (
    input &&
    input.event !== 'pre_tool' &&
    input.event !== 'approval' &&
    first &&
    typeof first === 'object'
  ) {
    // Bind both the route and environment here. The shared daemon can request
    // text, but cannot choose a command, profile or environment over the socket.
    const config = loadConfig(configFile, { voiceDir: VOICE_DIR });
    const harness = input.harness ?? 'claude';
    const style = config.style;
    if (style && config.language === 'ja') {
      const scoped = {
        ...config,
        spoken: {
          ...config.spoken,
          writerId: undefined,
          dsh: harness === 'dsh' ? dshRoute(input.raw?.dsh_model) : undefined,
        },
      };
      const { id, server } = await startWriter(
        token,
        (kind, prompt) =>
          kind === 'summary'
            ? write(prompt, scoped, style, { harness, dsccEnv })
            : tagAgent(prompt, scoped, style, { harness, env: process.env }),
        Math.max(config.spoken.timeoutMs, style.timeoutMs ?? 10000)
      );
      Object.assign(first, { writerId: id });
      const sent = await post(socketPath, first, 800, token);
      if (sent === 'failed') server.close();
      if (sent !== 'down') return;
    }
  }
  const compFile = path.join(dir, 'companion.json');
  const compLoaded = loadCompanionPolicy(compFile, { phoneConnected: false });
  const initialPolicy = !compLoaded.present
    ? DEFAULT_COMPANION_POLICY
    : compLoaded.ok
      ? compLoaded.policy
      : {
          ...DEFAULT_COMPANION_POLICY,
          enabled: true,
          route: /** @type {const} */ ('hold'),
          desiredRoute: /** @type {const} */ ('phone'),
        };
  const companion = createCompanionIpcClient({
    socketPath: companionSocketPath({ env: { ...process.env, ECHAN_HOME: dir }, token }),
    token,
    initialPolicy,
    policyFile: compFile,
    log,
  });
  if (compLoaded.present) {
    if (await companion.refreshPolicy()) {
      log(`companion: connected to bridge IPC (route=${companion.getPolicy().route})`);
    } else if (!compLoaded.ok) {
      log(`companion: ${compLoaded.error}; staying on hold until explicitly switched`);
    }
  }
  const daemon = createDaemon({
    loadSwitches: () => loadFlags(configFile),
    loadVoiceConfig: () => loadConfig(configFile, { voiceDir: VOICE_DIR }),
    engineUp,
    startEngine: () => startEngineCli(),
    speak: speakJob,
    makeSink: (config, toApp) => {
      const player = () => playerSink(config, { log });
      return toApp
        ? appSink({ socketPath: appSock, token, log, fallback: player, leadMs: config.leadMs })
        : player();
    },
    app: appClient({ socketPath: appSock, token, startApp: () => startApp(), log }),
    companion,
    log,
    onIdleExit: () => {
      log('idle, exiting');
      void shutdown();
    },
  });
  try {
    ({ close: closeServer } = await startDaemonServer({
      socketPath,
      daemon,
      onExit: shutdown,
      token,
    }));
  } catch (error) {
    daemon.close();
    if (!(error instanceof AlreadyRunningError)) throw error;
    // Another hook started it first: hand the event over and leave.
    if (first) await request({ socketPath, method: 'POST', path: '/v1/event', json: first, token });
    return;
  }
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  log(`started (pid ${process.pid})`);
  if (first) daemon.event(first);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then(() => {
      if (process.connected) process.disconnect?.();
    })
    .catch((error) => {
      fileLog(daemonLogPath())(`daemon: ${error instanceof Error ? error.message : error}`);
      process.exit(1);
    });
}
/* c8 ignore stop */
