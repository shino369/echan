// The echan daemon: takes hook events, decides by the switches, and speaks replies one at a time.
// The voice rules (dedupe, cooldown, engine check, reply shaping) are kyoten-voice's, unchanged.
import http from 'node:http';
import { listenPrivate } from '../shared/listen.js';
import { handleEvent } from '../voice/hook.js';
import { toHookInput } from './events.js';
import { createRunner } from './runner.js';

export const IDLE_MS = 30 * 60 * 1000;
export const MAX_EVENT_BYTES = 2 * 1024 * 1024;

/**
 * @typedef {import('../voice/config.js').VoiceConfig} VoiceConfig
 * @typedef {import('../voice/hook.js').Job} Job
 * @typedef {{
 *   loadSwitches: () => import('../shared/settings.js').Switches,
 *   loadVoiceConfig: () => VoiceConfig,
 *   engineUp: (port: number) => Promise<boolean>,
 *   speak: (job: Job, config: VoiceConfig, deps: {
 *     play: (pcm: Buffer, rate: number) => void, isAlive: () => boolean, log: (line: string) => void,
 *   }) => Promise<void>,
 *   makeSink: (config: VoiceConfig) => import('./sinks.js').Sink,
 *   log: (line: string) => void,
 *   onIdleExit: () => void,
 *   idleMs?: number,
 * }} DaemonDeps
 */

/** @param {DaemonDeps} deps */
export function createDaemon(deps) {
  const { log } = deps;
  const idleMs = deps.idleMs ?? IDLE_MS;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let idleTimer;
  /** @type {import('../voice/hook.js').ProgressState} */
  let progress = {};
  /** @type {Promise<void>} */
  let queue = Promise.resolve();

  const runner = createRunner({
    /** @param {{ job: Job, config: VoiceConfig }} task */
    run: async ({ job, config }, ctx) => {
      const sink = deps.makeSink(config);
      ctx.onCancel(() => sink.stop());
      await deps.speak(job, config, { play: sink.play, isAlive: ctx.isAlive, log });
      if (ctx.isAlive()) await sink.finish();
    },
    log,
    onIdle: () => armIdle(),
  });

  function armIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (!runner.busy) deps.onIdleExit();
    }, idleMs);
    idleTimer.unref?.();
  }

  /** @param {import('./events.js').DaemonEvent} input */
  async function handle(input) {
    if (input.event === 'pre_tool') return;
    const switches = deps.loadSwitches();
    if (!switches.voice) return;
    const config = deps.loadVoiceConfig();
    const result = await handleEvent(input, config, {
      up: deps.engineUp,
      start: (job) => void runner.start({ job, config }),
      env: {},
      isPlaying: () => runner.busy,
      readState: () => progress,
      writeState: (state) => (progress = state),
    });
    log(`${input.harness} ${input.event}: ${result.spoken ? 'speaking' : result.reason}`);
  }

  armIdle();
  return {
    /**
     * Queues one hook event and answers at once; events are handled in arrival order.
     * @param {unknown} body
     */
    event(body) {
      const input = toHookInput(body);
      if (!input) return { ok: false, error: 'not a hook event' };
      armIdle();
      queue = queue
        .then(() => handle(input))
        .catch((error) => log(`event: ${error instanceof Error ? error.message : error}`));
      return { ok: true };
    },
    /** Waits until every queued event is handled (tests and shutdown). */
    settled: () => queue,
    stop() {
      runner.cancel();
      return { ok: true };
    },
    status() {
      return { ok: true, pid: process.pid, speaking: runner.busy, switches: deps.loadSwitches() };
    },
    close() {
      clearTimeout(idleTimer);
      runner.cancel();
    },
  };
}

/** @param {http.ServerResponse} res @param {number} status @param {Record<string, unknown>} body */
function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** @param {http.IncomingMessage} req @returns {Promise<unknown>} undefined when too large or not JSON */
async function readJson(req) {
  /** @type {Buffer[]} */
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > MAX_EVENT_BYTES) return undefined;
    parts.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    return undefined;
  }
}

/**
 * HTTP over the daemon's private socket: POST /v1/event, GET /v1/status, POST /v1/stop (stop
 * speaking), POST /v1/exit.
 * @param {{ socketPath: string, daemon: ReturnType<typeof createDaemon>, onExit: () => void }} options
 */
export async function startDaemonServer({ socketPath, daemon, onExit }) {
  const server = http.createServer(async (req, res) => {
    const route = `${req.method} ${(req.url ?? '').split('?')[0]}`;
    if (route === 'POST /v1/event') {
      const body = await readJson(req);
      if (body === undefined)
        return sendJson(res, 400, { ok: false, error: 'invalid or too large' });
      const answer = daemon.event(body);
      return sendJson(res, answer.ok ? 200 : 400, answer);
    }
    req.resume();
    if (route === 'GET /v1/status') return sendJson(res, 200, daemon.status());
    if (route === 'POST /v1/stop') return sendJson(res, 200, daemon.stop());
    if (route === 'POST /v1/exit') {
      sendJson(res, 200, { ok: true });
      return setImmediate(onExit);
    }
    return sendJson(res, 404, { ok: false, error: `no route ${route}` });
  });
  server.requestTimeout = 10_000;
  await listenPrivate(server, socketPath, 'The echan daemon');
  return {
    server,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve(undefined));
      }),
  };
}
