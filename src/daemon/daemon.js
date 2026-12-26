// The echan daemon: takes hook events, decides by the switches, and speaks replies one at a time.
// The voice rules (dedupe, cooldown, engine check, reply shaping) are kyoten-voice's, unchanged.
import http from 'node:http';
import { MAX_EVENT_BYTES } from '../../hooks/echan/hook.js';
import { listenPrivate } from '../shared/listen.js';
import { validAuthToken } from '../shared/paths.js';
import { handleStop, progressOf, replyOf, selectProgress, textHash } from '../voice/hook.js';
import { releaseWriter } from '../voice/writer.js';
import { dshRoute } from '../voice/dsh.js';
import { approvalLine } from './approval.js';
import { bubbleLines, showLines, toolHook } from './avatar.js';
import { toHookInput } from './events.js';
import { createRunner } from './runner.js';
import { displayLine, sayLine } from '../voice/say.js';
import { stopEnglish } from '../voice/english.js';
import { englishProse, redactReply, toSpeech } from '../voice/speech.js';

/** @param {unknown} v @returns {v is Record<string, any>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

export const IDLE_MS = 30 * 60 * 1000;
export { MAX_EVENT_BYTES };
export const MAX_QUEUE = 64;
const MAX_PROGRESS_SESSIONS = 64;
const DSH_ROUTE_WAIT_MS = 250;
const AVATAR_WAIT_MS = 5000;
/** @typedef {import('./events.js').DaemonEvent} DaemonEvent */
/** @typedef {{session:string,hash:string,native:boolean,at:number,replace?:(event:DaemonEvent)=>void}} DshStop */
/** After a failed engine start, events wait this long before the daemon tries again. */
export const ENGINE_RETRY_MS = 60 * 1000;

/**
 * @typedef {import('../voice/config.js').VoiceConfig} VoiceConfig
 * @typedef {import('../voice/hook.js').Job} Job
 * @typedef {{
 *   loadSwitches: () => Pick<import('../shared/config.js').Flags, 'voice' | 'avatar'> & Partial<import('../shared/config.js').Flags>,
 *   loadVoiceConfig: () => VoiceConfig,
 *   engineUp: (port: number) => Promise<boolean>,
 *   startEngine?: () => Promise<boolean>,
 *   now?: () => number,
 *   speak: typeof import('../voice/say.js').speakJob,
 *   makeSink: (config: VoiceConfig, toApp: boolean) => import('./sinks.js').Sink,
 *   app: Pick<ReturnType<typeof import('./app.js').appClient>, 'ensure' | 'send'>,
 *   bubble?: typeof bubbleLines,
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
  /** @type {Map<string, string>} */
  const lastNoteBySession = new Map();
  // The fork's Stop hook fires just before native turn/end. Match only opposite
  // sources and consume each pair, so repeated replies in one source still play.
  /** @type {Set<()=>void>} */
  const waiting = new Set();
  /** @type {DshStop[]} */
  const dshStops = [];
  /** @type {number | undefined} */
  let lastProgressAt;
  /** @type {Promise<void>} */
  let queue = Promise.resolve();
  let queued = 0;
  // stop() must also invalidate lines queued before a runner exists.
  let sayGeneration = 0;
  let queuedApprovals = 0;
  /** @type {(() => void) | undefined} */
  let interruptReply;
  const now = deps.now ?? Date.now;
  const automatic = () => !deps.loadSwitches().control;
  let engineFailedAt = -Infinity;
  /** @type {Promise<boolean> | undefined} */
  let startingEngine;

  /**
   * The engine is up, or voice is on and the daemon starts it (once per ENGINE_RETRY_MS after a
   * failure), so a stopped engine does not leave every reply in the dialogue box.
   * @param {number} port
   * @param {boolean} [wait] An approval with a dialogue box can be delivered immediately.
   */
  async function upOrStart(port, wait = true) {
    if (await deps.engineUp(port)) return true;
    if (!deps.startEngine || now() - engineFailedAt < ENGINE_RETRY_MS) return false;
    if (!startingEngine) {
      log('engine down: starting it');
      // The CLI can fail just because the local tagger failed. Check the port.
      startingEngine = deps
        .startEngine()
        .catch(() => false)
        .then(() => deps.engineUp(port))
        .catch(() => false)
        .then((up) => {
          startingEngine = undefined;
          if (!up) {
            engineFailedAt = now();
            log(`engine did not start; next try in ${ENGINE_RETRY_MS / 1000} s`);
          }
          return up;
        });
    }
    return wait ? startingEngine : false;
  }

  /**
   * Only one queued reply can be waiting here. An approval supersedes that reply,
   * but the engine keeps starting for the next job.
   * @param {number} port
   */
  async function replyEngine(port) {
    if (queuedApprovals) return false;
    const interrupted = Promise.withResolvers();
    interruptReply = () => interrupted.resolve(false);
    try {
      return await Promise.race([upOrStart(port), interrupted.promise]);
    } finally {
      interruptReply = undefined;
    }
  }

  /**
   * @typedef {{ kind: 'speak', job: Job, config: VoiceConfig, toApp: boolean }
   *   | { kind: 'approval', line: string, harness: string, switches: ReturnType<DaemonDeps['loadSwitches']> }
   *   | { kind: 'bubble', reply: string, clean?: boolean, harness: string, config: VoiceConfig, progress?: boolean }} Task
   * @typedef {import('./runner.js').RunContext<Task>} RunContext
   */

  /**
   * A partial synthesis can already have sent PCM. Drain the sink before reporting failure.
   * @param {Job} job @param {VoiceConfig} config @param {boolean} toApp @param {RunContext} ctx
   */
  async function play(job, config, toApp, ctx) {
    const sink = deps.makeSink(config, toApp);
    ctx.onCancel(() => sink.stop());
    let played = false;
    const result = await deps.speak(job, config, {
      play: (pcm, rate) => {
        if (pcm.length) played = true;
        sink.play(pcm, rate);
      },
      onLine: (input) =>
        sink.line?.(
          Array.isArray(job.tags) ? displayLine(input, job.tags[0] ?? null) : input,
          job.cue
        ),
      isAlive: job.tags ? ctx.isAlive : () => ctx.isAlive() && automatic(),
      log,
    });
    if (!ctx.isAlive()) return false;
    try {
      await sink.finish();
    } catch (error) {
      log(`playback: ${error instanceof Error ? error.message : error}`);
      return false;
    }
    return ctx.isAlive() && played && result !== false;
  }

  /** @param {() => boolean} isAlive */
  async function waitForAvatar(isAlive) {
    const deadline = Date.now() + AVATAR_WAIT_MS;
    while (isAlive() && Date.now() < deadline) {
      if (await deps.app.ensure()) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  }

  /** @param {Extract<Task, {kind:'approval'}>} task @param {RunContext} ctx */
  async function announce({ line, harness, switches }, ctx) {
    // Wait inside the cancellable job so the event queue can still accept newer replies.
    let toApp = false;
    if (switches.avatar) {
      toApp = await waitForAvatar(ctx.isAlive);
      if (!ctx.isAlive() || !automatic()) return;
      if (toApp) void deps.app.send({ hook: 'approval' });
    }
    const bubble = toApp && switches.bubble !== false;
    if (switches.voice && deps.loadSwitches().voice) {
      const config = { ...deps.loadVoiceConfig(), style: null };
      if (await upOrStart(config.port, !bubble)) {
        if (!ctx.isAlive() || !automatic()) return;
        if (deps.loadSwitches().voice) {
          log(`${harness} approval: speaking`);
          if (await play({ requests: [line], harness }, config, toApp, ctx)) return;
        }
      } else {
        log(`${harness} approval: engine down`);
      }
    }
    if (bubble && ctx.isAlive()) {
      const current = deps.loadSwitches();
      if (current.control || !current.avatar || current.bubble === false) return;
      log(`${harness} approval: dialogue box`);
      await showLines([{ text: line, tag: null }], { send: deps.app.send, isAlive: ctx.isAlive });
    }
  }

  const runner = createRunner({
    /** @param {Task} task */
    run: async (task, ctx) => {
      if (task.kind === 'approval') return announce(task, ctx);
      if (task.kind === 'bubble') {
        const lines = await (deps.bubble ?? bubbleLines)(task.reply, task.config, {
          harness: task.harness,
          log,
          progress: task.progress,
          clean: task.clean === true,
        });
        await showLines(lines, {
          send: deps.app.send,
          isAlive: () => ctx.isAlive() && automatic(),
        });
        return;
      }
      return play(task.job, task.config, task.toApp, ctx);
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

  /**
   * A bridge can finish just before Cordis reports the generating model. Hold
   * its queue position briefly. The route and the writer belong to the same
   * event, so a match must replace the whole event, not just its metadata.
   * @param {DshStop} entry @param {DaemonEvent} bridge
   * @returns {Promise<DaemonEvent|null>}
   */
  function waitForRoute(entry, bridge) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(bridge), DSH_ROUTE_WAIT_MS);
      const cancel = () => finish(null);
      /** @param {DaemonEvent|null} selected */
      function finish(selected) {
        clearTimeout(timer);
        waiting.delete(cancel);
        delete entry.replace;
        if (selected !== bridge) void releaseWriter(bridge.writerId);
        resolve(selected);
      }
      entry.replace = finish;
      waiting.add(cancel);
    });
  }

  /** @param {DaemonEvent} input @param {boolean} full */
  function selectEvent(input, full) {
    if (input.harness !== 'dsh' || input.event !== 'stop' || !input.session) return input;
    const reply = replyOf(input);
    if (!reply) return input;
    const hash = textHash(reply);
    const native = input.raw?.dsh_native === true;
    const routed = dshRoute(input.raw?.dsh_model);
    const at = now();
    // Pair in arrival order. Two turns in the same session may finish before
    // either native copy arrives, even when their visible text is identical.
    const match = dshStops.findIndex(
      (prior) =>
        prior.session === input.session &&
        prior.native !== native &&
        prior.hash === hash &&
        at - prior.at < 10000
    );
    if (match >= 0) {
      const [prior] = dshStops.splice(match, 1);
      if (prior.replace && routed) prior.replace(input);
      else void releaseWriter(input.writerId);
      return null;
    }
    // Only an accepted event may reserve a match or start a timer.
    if (full) return input;
    const entry = { session: input.session, hash, native, at };
    dshStops.push(entry);
    if (dshStops.length > MAX_QUEUE) dshStops.shift();
    return !native && !routed ? waitForRoute(entry, input) : input;
  }

  /** @param {import('./events.js').DaemonEvent} input */
  async function handle(input) {
    const switches = deps.loadSwitches();
    if (switches.control) return;
    if (input.event === 'approval') {
      if (!switches.voice && !switches.avatar) return;
      const harness = input.harness ?? 'claude';
      void runner.start({
        kind: 'approval',
        line: approvalLine(input.raw, harness),
        harness,
        switches,
      });
      return;
    }
    const toApp = switches.avatar ? await deps.app.ensure() : false;
    if (switches.avatar && !automatic()) return;
    const hook = toApp ? toolHook(input) : null;
    if (hook) void deps.app.send({ hook });
    if (input.event === 'pre_tool' || queuedApprovals || (!switches.voice && !toApp)) return;
    const config = deps.loadVoiceConfig();
    const bubbleOn = switches.bubble !== false;
    const progressOn =
      typeof switches.progress === 'boolean'
        ? switches.progress
        : Boolean(config.progress?.enabled);
    const effectiveConfig = {
      ...config,
      spoken: {
        ...config.spoken,
        // Null disables CLI calls for old or incomplete hook deliveries.
        // Undefined is reserved for the process that owns the CLI environment.
        writerId: input.writerId ?? null,
        dsh: input.harness === 'dsh' ? dshRoute(input.raw?.dsh_model) : undefined,
      },
      progress: { ...config.progress, enabled: progressOn },
    };

    // Transfer the writer to playback. Skipped events release it in the queue.
    /** @param {Task} task */
    function start(task) {
      if (!automatic()) return;
      const id = input.writerId;
      input.writerId = undefined;
      void runner.start(task).finally(() => releaseWriter(id));
    }

    if (input.event === 'post_tool') {
      const session = `${input.harness}:${input.session ?? ''}`;
      const readState = () => ({ lastId: lastNoteBySession.get(session), lastAt: lastProgressAt });
      /** @param {{ lastId: string, lastAt: number }} next */
      const writeState = ({ lastId, lastAt }) => {
        lastProgressAt = lastAt;
        lastNoteBySession.delete(session);
        lastNoteBySession.set(session, lastId);
        if (lastNoteBySession.size > MAX_PROGRESS_SESSIONS) {
          const oldest = lastNoteBySession.keys().next().value;
          if (oldest !== undefined) lastNoteBySession.delete(oldest);
        }
      };
      if (!switches.voice && (!toApp || !bubbleOn)) {
        if (progressOn) log(`${input.harness} post_tool: output off`);
        return;
      }
      const picked = selectProgress(input, effectiveConfig, {
        isPlaying: () => runner.busy,
        readState,
      });
      if (!picked.ok) {
        log(`${input.harness} post_tool: ${picked.reason}`);
        return;
      }
      if (switches.voice) {
        const up = await replyEngine(effectiveConfig.port);
        if (queuedApprovals || !automatic()) return;
        if (up) {
          writeState({ lastId: picked.key, lastAt: picked.now });
          start({
            kind: 'speak',
            job: {
              requests: picked.requests,
              ...(effectiveConfig.jev === false
                ? { reply: picked.redacted, clean: picked.clean }
                : {}),
              harness: input.harness ?? 'claude',
              progress: true,
            },
            config: effectiveConfig,
            toApp,
          });
          log(`${input.harness} post_tool: speaking`);
          return;
        }
        log(`${input.harness} post_tool: engine down`);
      }
      if (!toApp || !bubbleOn) return;
      writeState({ lastId: picked.key, lastAt: picked.now });
      start({
        kind: 'bubble',
        reply: picked.redacted,
        clean: picked.clean,
        harness: input.harness ?? 'claude',
        config: effectiveConfig,
        progress: true,
      });
      log(`${input.harness} post_tool: dialogue box`);
      return;
    }

    let reason = 'voice off';
    if (switches.voice) {
      const result = await handleStop(input, effectiveConfig, {
        up: replyEngine,
        start: (job) => start({ kind: 'speak', job, config: effectiveConfig, toApp }),
      });
      if (queuedApprovals) return;
      log(`${input.harness} ${input.event}: ${result.spoken ? 'speaking' : result.reason}`);
      if (result.spoken) return;
      reason = result.reason ?? '';
    }
    // No voice (switched off, or the engine is down): the reply goes to the dialogue box when on.
    if (!toApp || !bubbleOn || (reason !== 'voice off' && reason !== 'engine down')) return;
    const reply = replyOf(input);
    if (!reply) return;
    const redacted = redactReply(reply, config.english);
    start({
      kind: 'bubble',
      reply: redacted,
      clean: redacted === reply,
      harness: input.harness ?? 'claude',
      config: effectiveConfig,
    });
    log(`${input.harness} stop: dialogue box`);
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
      if (!automatic()) {
        log(`${input.harness} ${input.event}: control mode`);
        void releaseWriter(input.writerId);
        return { ok: true };
      }
      // A matching native reply takes the bridge's existing place in the queue.
      const full = queued >= MAX_QUEUE;
      const selected = selectEvent(input, full);
      if (!selected) return { ok: true };
      if (full) return { ok: false, error: 'daemon queue full' };
      if (input.event === 'approval') {
        queuedApprovals++;
        interruptReply?.();
      }
      // Codex can append a final reply or start another turn as soon as this event is acknowledged.
      if (input.harness === 'codex' && input.event === 'post_tool') {
        input.progressNote = progressOf(input);
      }
      armIdle();
      queued++;
      queue = queue
        .then(async () => {
          const event = await selected;
          if (!event) return;
          if (event.event === 'approval') queuedApprovals--;
          try {
            await handle(event);
          } finally {
            void releaseWriter(event.writerId);
          }
        })
        .catch((error) => log(`event: ${error instanceof Error ? error.message : error}`))
        .finally(() => {
          queued--;
        });
      return { ok: true };
    },
    /**
     * Full-control speech: one line as written, with its leading voice tag, through the runner
     * (no tagger, no summary). Needs `control` and `voice` on. Resolves when the line is accepted
     * (or refused); `done` settles with whether the line finished.
     * @param {unknown} body
     * @param {boolean} [preview] English voice test, limited to automatic English prose.
     * @returns {Promise<{ ok: true, done: Promise<{ spoken: boolean }> } | { ok: false, error: string, fix?: string }>}
     */
    say(body, preview = false) {
      if (!isObject(body) || typeof body.text !== 'string' || !body.text.trim()) {
        return Promise.resolve({
          ok: false,
          error: 'say takes { text: "[囁き]…" }',
          fix: 'echan say "[囁き]こんにちは"',
        });
      }
      if (body.cue !== undefined && body.cue !== null && typeof body.cue !== 'string') {
        return Promise.resolve({
          ok: false,
          error: 'cue must be a cue name or null',
          fix: 'echan cues',
        });
      }
      const switches = deps.loadSwitches();
      if (!preview && !switches.control) {
        return Promise.resolve({
          ok: false,
          error: 'control mode is off',
          fix: 'echan control on',
        });
      }
      if (!switches.voice) {
        return Promise.resolve({ ok: false, error: 'voice is off', fix: 'echan voice on' });
      }
      /** @type {VoiceConfig} */
      let config;
      try {
        config = deps.loadVoiceConfig();
      } catch (error) {
        return Promise.resolve({
          ok: false,
          error: `could not load the voice config: ${error instanceof Error ? error.message : error}`,
          fix: 'check the "tts" settings in config.json, then: echan voice status',
        });
      }
      if (queued >= MAX_QUEUE) return Promise.resolve({ ok: false, error: 'daemon queue full' });
      /** @type {ReturnType<typeof sayLine>} */
      const parsed = preview
        ? { ok: true, requests: toSpeech(body.text, config), tag: null }
        : sayLine(body.text, config);
      if (!parsed.ok) return Promise.resolve(parsed);
      if (preview && (!config.english || !englishProse(parsed.requests.join(' ')))) {
        return Promise.resolve({
          ok: false,
          error: 'English preview unavailable',
          fix: 'enable English and provide an English line',
        });
      }
      const cue = /** @type {string | null | undefined} */ (body.cue);
      const job = {
        requests: parsed.requests,
        tags: parsed.requests.map(() => parsed.tag),
        harness: 'say',
        ...(cue !== undefined && { cue }),
      };
      const generation = sayGeneration;
      const activeSwitches = () => {
        if (generation !== sayGeneration) return null;
        const current = deps.loadSwitches();
        return (preview || current.control) && current.voice ? current : null;
      };
      armIdle();
      queued++;
      return new Promise((resolve) => {
        /** @param {{ ok: true, done: Promise<{ spoken: boolean }> } | { ok: false, error: string, fix?: string }} value */
        const answer = (value) => resolve(value);
        queue = queue
          .then(async () => {
            const cancelled = () => answer({ ok: false, error: 'say cancelled' });
            if (!activeSwitches()) return cancelled();
            const up = await upOrStart(config.port);
            const enabled = activeSwitches();
            if (!enabled) return cancelled();
            if (!up) {
              answer({ ok: false, error: 'engine down', fix: 'echan voice on' });
              return;
            }
            const ready =
              enabled.avatar && (await waitForAvatar(() => activeSwitches()?.avatar === true));
            const current = activeSwitches();
            if (!current) return cancelled();
            const toApp = ready && current.avatar;
            log('say: speaking');
            const done = runner.start({ kind: 'speak', job, config, toApp });
            answer({ ok: true, done: done.then((played) => ({ spoken: played === true })) });
          })
          .catch((error) => {
            log(`say: ${error instanceof Error ? error.message : error}`);
            answer({ ok: false, error: 'say failed' });
          })
          .finally(() => {
            queued--;
          });
      });
    },
    /** Waits until every queued event is handled (tests and shutdown). */
    settled: () => queue,
    stop() {
      stopEnglish();
      sayGeneration++;
      for (const cancel of waiting) cancel();
      runner.cancel();
      return { ok: true };
    },
    status() {
      return { ok: true, pid: process.pid, speaking: runner.busy, switches: deps.loadSwitches() };
    },
    close() {
      stopEnglish();
      sayGeneration++;
      clearTimeout(idleTimer);
      for (const cancel of waiting) cancel();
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
 * HTTP over the daemon's private socket: POST /v1/event, POST /v1/say (full-control speech),
 * POST /v1/english-test (automatic English prose only), GET /v1/status,
 * POST /v1/stop (stop speaking), POST /v1/exit.
 * @param {{ socketPath: string, daemon: ReturnType<typeof createDaemon>, onExit: () => void, token?: string }} options
 */
export async function startDaemonServer({ socketPath, daemon, onExit, token }) {
  const server = http.createServer(async (req, res) => {
    if (token && !validAuthToken(req.headers.authorization, token)) {
      req.resume();
      return sendJson(res, 401, { ok: false, error: 'unauthorized' });
    }
    const route = `${req.method} ${(req.url ?? '').split('?')[0]}`;
    if (route === 'POST /v1/event') {
      const body = await readJson(req);
      if (body === undefined)
        return sendJson(res, 400, { ok: false, error: 'invalid or too large' });
      const answer = daemon.event(body);
      return sendJson(res, answer.ok ? 200 : 400, answer);
    }
    if (route === 'POST /v1/say' || route === 'POST /v1/english-test') {
      const body = await readJson(req);
      if (body === undefined)
        return sendJson(res, 400, { ok: false, error: 'invalid or too large' });
      let answer;
      try {
        answer = await daemon.say(body, route === 'POST /v1/english-test');
      } catch (error) {
        return sendJson(res, 500, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (!answer.ok)
        return sendJson(res, 400, {
          ok: false,
          error: answer.error,
          ...(answer.fix !== undefined && { fix: answer.fix }),
        });
      if (isObject(body) && body.wait === true) {
        return sendJson(res, 200, { ok: true, ...(await answer.done) });
      }
      return sendJson(res, 200, { ok: true });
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
