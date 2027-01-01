// The echan daemon: takes hook events, decides by the switches, and speaks replies one at a time.
// The voice rules (dedupe, cooldown, engine check, reply shaping) are kyoten-voice's, unchanged.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { MAX_EVENT_BYTES } from '../../hooks/echan/hook.js';
import { listenPrivate } from '../shared/listen.js';
import { validAuthToken } from '../shared/paths.js';
import { handleStop, progressOf, replyOf, selectProgress, textHash } from '../voice/hook.js';
import { releaseWriter } from '../voice/writer.js';
import { dshRoute } from '../voice/dsh.js';
import { approvalLine } from './approval.js';
import { bubbleLines, lineSeconds, showLines, toolHook } from './avatar.js';
import { createSessionRegistry, decideTarget, DEFAULT_COMPANION_POLICY } from './companion.js';
import { sessionKey, sessionLabel, toHookInput } from './events.js';
import { createRunner } from './runner.js';
import { teeSink } from './sinks.js';
import { displayLine, sayLine } from '../voice/say.js';
import { stopEnglish, warmVoice } from '../voice/english.js';
import { redactReply, toSpeech } from '../voice/speech.js';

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
 * @typedef {import('./companion.js').CompanionPolicy} CompanionPolicy
 * @typedef {import('./companion.js').TargetDecision} TargetDecision
 * @typedef {import('./companion.js').PublicSession & {key:string,audience?:string[],shareId?:string,captionsAtAdmission?:boolean}} SessionEntry
 * @typedef {{policy:CompanionPolicy, audience?:string[], shareId?:string, orderedPlayback?:boolean, connected?:boolean}} Admission
 * @typedef {{
 *   getPolicy: () => CompanionPolicy,
 *   isConnected?: () => boolean,
 *   isMuted?: (key:string) => boolean,
 *   orderedPlayback?: () => boolean,
 *   playbackBusy?: (key:string) => boolean,
 *   canQueuePlayback?: () => boolean,
 *   admit?: (candidate: import('./companion.js').ShareCandidate) => Promise<Admission|null>,
 *   canBufferOffline?: () => boolean,
 *   refreshPolicy?: (candidate?: import('./companion.js').ShareCandidate) => Promise<boolean>,
 *   makeRemoteSink: (meta: {
 *     sessionId: string,
 *     sessionKey?: string | null,
 *     routeGen: number,
 *     captions: boolean,
 *     inboxOnly?: boolean,
 *     audience?: string[],
 *     shareId?:string,
 *     onDrop: (reason: Error) => void,
 *   }) => import('./sinks.js').Sink,
 *   sendState?: (event: {
 *     shareId?:string,
 *     sessionId: string,
 *     sessionKey?: string | null,
 *     codexTurn?: string,
 *     daemonId?: string,
 *     harness: string,
 *     label: string,
 *     routeGen: number,
 *     kind: 'pre_tool' | 'post_tool' | 'post_tool_error' | 'approval' | 'stop',
 *     at: number,
 *   }) => void | Promise<void>,
 *   sendCaption?: (event: {
 *     shareId?:string,
 *     inboxOnly?: boolean,
 *     sessionId: string,
 *     sessionKey?: string | null,
 *     routeGen: number,
 *     lines: Array<{ text: string | null, tag: string | null }>,
 *     reason: 'voice-off' | 'engine-down' | 'tts-failed' | 'approval-fallback',
 *     at: number,
 *   }) => void | Promise<void>,
 *   onHold?: (reason: string, routeGen: number) => void,
 * }} CompanionBridge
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
 *   companion?: CompanionBridge,
 *   companionPollMs?: number,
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
  const sessions = createSessionRegistry();
  const daemonId = randomUUID();
  let lastSelectionSig = '';
  let lastRouteSig = '';
  /** @type {TargetDecision | null} */
  let activeCompanion = null;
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
  // Offline completions use a separate, bounded tail. Live mobile replies
  // wait inside the normal event queue, before acquiring their runner.
  let inboxTail = Promise.resolve();
  // stop() must also invalidate lines queued before a runner exists.
  let playbackGeneration = 0;
  /** @type {Set<()=>Promise<void>>} */
  const queuedApprovals = new Set();
  /** @type {(() => void) | undefined} */
  let interruptReply;
  /** @type {string | null} */
  let pendingReplyKey = null;
  /** @param {string|null|undefined} key */
  const muted = (key) => Boolean(key && deps.companion?.isMuted?.(key));
  /** @param {CompanionPolicy} p */
  const orderedPlayback = (p) =>
    p.selectionMode === 'all-shared' && deps.companion?.orderedPlayback?.();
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

  /** A preview or manual line can be cancelled while a shared engine is loading.
   * Leave the startup available to later callers, but free the queue immediately.
   * @param {import('../voice/config.js').VoiceConfig} config */
  async function sayEngine(config) {
    if (config.language !== 'ja' && !config.asr) return true;
    const interrupted = Promise.withResolvers();
    const cancel = () => interrupted.resolve(false);
    waiting.add(cancel);
    try {
      return await Promise.race([upOrStart(config.port), interrupted.promise]);
    } finally {
      waiting.delete(cancel);
    }
  }

  /**
   * Only one queued reply can be waiting here. An approval supersedes that reply,
   * but the engine keeps starting for the next job.
   * @param {number} port
   * @param {string|null} key
   */
  async function replyEngine(port, key) {
    if (queuedApprovals.size) return false;
    const interrupted = Promise.withResolvers();
    pendingReplyKey = key;
    interruptReply = () => interrupted.resolve(false);
    try {
      return await Promise.race([upOrStart(port), interrupted.promise]);
    } finally {
      interruptReply = undefined;
      pendingReplyKey = null;
    }
  }

  /** @returns {CompanionPolicy} */
  function getPolicy() {
    return deps.companion?.getPolicy() ?? DEFAULT_COMPANION_POLICY;
  }

  /**
   * True when an earlier companion decision still matches the current policy and `routeGen`.
   * @param {TargetDecision | null | undefined} decision
   */
  function stillCurrent(decision) {
    if (!decision) return true;
    const p = getPolicy();
    if (decision.action === 'local') {
      if (!p.enabled) return true;
      return p.route === 'pc' && p.routeGen === decision.routeGen;
    }
    if (!p.enabled || p.routeGen !== decision.routeGen) return false;
    if (decision.action === 'inbox') {
      if (p.route !== 'hold' || p.desiredRoute !== 'phone') return false;
    } else {
      if (p.route === 'hold') return false;
      if (decision.playRemote && !decision.playLocal && p.route !== 'phone') return false;
      if (decision.playLocal && decision.playRemote && p.route !== 'both') return false;
    }
    return (
      decision.sessionKey !== null &&
      p.sharedSessions.includes(decision.sessionKey) &&
      (p.selectionMode === 'all-shared' || p.selectedSession === decision.sessionKey)
    );
  }

  /** Resets progress suppression on selection changes and cancels stale companion playback. */
  function syncCompanionPolicy() {
    const p = getPolicy();
    const selectionSig = `${p.selectionMode}:${p.selectedSession ?? ''}:${p.sharedSessions.join(',')}`;
    const routeSig = `${p.enabled}:${p.route}:${p.routeGen}:${selectionSig}`;
    if (lastSelectionSig && selectionSig !== lastSelectionSig) {
      lastNoteBySession.clear();
      lastProgressAt = undefined;
    }
    if (
      lastRouteSig &&
      routeSig !== lastRouteSig &&
      activeCompanion &&
      !stillCurrent(activeCompanion)
    ) {
      runner.cancel();
    }
    lastSelectionSig = selectionSig;
    lastRouteSig = routeSig;
  }

  /** @param {SessionEntry | null} [entry] */
  async function refreshCompanion(entry) {
    if (!deps.companion?.refreshPolicy) return;
    try {
      await deps.companion.refreshPolicy(
        entry ? { key: entry.key, label: entry.label } : undefined
      );
    } catch {
      // keep fail-closed policy state
    }
    syncCompanionPolicy();
  }

  /** @param {DaemonEvent} input @param {SessionEntry | null} [entry] */
  function evaluate(input, entry = sessions.observe(input, now())) {
    syncCompanionPolicy();
    const policy = getPolicy();
    const decision = decideTarget(input, policy, {
      phoneConnected: deps.companion?.isConnected?.() ?? true,
      bufferOffline: deps.companion?.canBufferOffline?.() ?? false,
    });
    return { policy, entry, decision };
  }

  /** @param {DaemonEvent} input @param {TargetDecision} decision @param {SessionEntry | null} entry */
  function emitState(input, decision, entry) {
    if (!deps.companion?.sendState || !decision.shareState || !entry) return;
    const kind = toolHook(input);
    Promise.resolve(
      deps.companion.sendState({
        ...(entry.shareId && { shareId: entry.shareId }),
        sessionId: entry.id,
        sessionKey: entry.key,
        daemonId,
        ...(input.harness === 'codex' &&
        typeof input.raw?.turn_id === 'string' &&
        !input.raw.agent_id
          ? { codexTurn: input.raw.turn_id }
          : {}),
        harness: entry.harness,
        label: entry.label,
        routeGen: decision.routeGen,
        kind,
        at: now(),
      })
    ).catch((error) =>
      log(`companion state: ${error instanceof Error ? error.message : String(error)}`)
    );
  }

  /**
   * @param {Array<{ text: string, tag: string | null }>} lines
   * @param {'voice-off' | 'engine-down' | 'tts-failed' | 'approval-fallback'} reason
   * @param {TargetDecision | undefined} decision
   * @param {SessionEntry | null | undefined} entry
   */
  function emitRemoteCaptions(lines, reason, decision, entry) {
    if (!deps.companion?.sendCaption || !decision || !entry) return;
    if (!decision.playRemote && !decision.showRemoteAvatar) return;
    const captionsOn = getPolicy().captions && entry.captionsAtAdmission !== false;
    Promise.resolve(
      deps.companion.sendCaption({
        ...(entry.shareId && { shareId: entry.shareId }),
        ...(decision.action === 'inbox' ? { inboxOnly: true } : {}),
        sessionId: entry.id,
        sessionKey: entry.key,
        routeGen: decision.routeGen,
        lines: lines.map((l) => ({ text: captionsOn ? l.text : null, tag: l.tag })),
        reason,
        at: now(),
      })
    ).catch((error) =>
      log(`companion caption: ${error instanceof Error ? error.message : String(error)}`)
    );
  }

  const LEADING_TAG = /^\[[^\]\n]*\]/;

  /**
   * Builds the delivery sink for one playback job.
   * When `playLocal` is false (`route=phone`), `deps.makeSink` is never invoked so local PC
   * speakers and `playerSink` cannot fire under any failure condition.
   * In `Both` mode (`playLocal === true`), remote errors are isolated and never invoke `onHold`.
   * @param {VoiceConfig} config @param {boolean} toApp @param {TargetDecision | undefined} decision @param {SessionEntry | null | undefined} entry
   * @param {() => void} [onRemoteDrop]
   * @returns {import('./sinks.js').Sink}
   */
  function buildSink(config, toApp, decision, entry, onRemoteDrop) {
    if (!decision?.playRemote || !deps.companion || !entry) {
      return deps.makeSink(config, toApp);
    }
    const holdOnDrop = !decision.playLocal && decision.action !== 'inbox';
    /** @type {import('./sinks.js').Sink | null} */
    let remote = null;
    /** @type {Error | null} */
    let initError = null;
    try {
      remote = deps.companion.makeRemoteSink({
        ...(decision.action === 'inbox' ? { inboxOnly: true } : {}),
        ...(entry.audience && { audience: entry.audience }),
        ...(entry.shareId && { shareId: entry.shareId }),
        sessionId: entry.id,
        sessionKey: entry.key,
        routeGen: decision.routeGen,
        captions: getPolicy().captions && entry.captionsAtAdmission !== false,
        onDrop: (reason) => {
          onRemoteDrop?.();
          if (holdOnDrop) deps.companion?.onHold?.(reason.message, decision.routeGen);
        },
      });
    } catch (error) {
      initError = error instanceof Error ? error : new Error(String(error));
      log(`remote sink init: ${initError.message}`);
      onRemoteDrop?.();
      if (holdOnDrop) deps.companion.onHold?.(initError.message, decision.routeGen);
    }
    if (decision.playLocal) {
      const local = deps.makeSink(config, toApp);
      return remote ? teeSink(local, remote, { log }) : local;
    }
    if (!remote) {
      return {
        play: () => {},
        line: () => {},
        finish: async () => {
          throw initError ?? new Error('remote sink unavailable');
        },
        stop: () => {},
      };
    }
    if (decision.showLocalAvatar && toApp) {
      // Display-only PC avatar: mirror valid `/v1/command` payloads silently while audio plays remotely.
      const target = remote;
      return {
        line: (rawText, cue) => {
          target.line?.(rawText, cue);
          const lead = rawText.match(LEADING_TAG)?.[0];
          const body = (lead ? rawText.slice(lead.length) : rawText).trim();
          if (body) {
            void deps.app.send({
              text: body.slice(0, 200),
              for: lineSeconds(body),
              ...(lead && cue === undefined ? { tag: lead } : {}),
            });
          }
          if (typeof cue === 'string' && cue) {
            void deps.app.send({ cue });
          }
        },
        play: (pcm, rate) => target.play(pcm, rate),
        finish: () => target.finish(),
        stop: () => target.stop(),
      };
    }
    return remote;
  }

  /**
   * @typedef {{ kind: 'speak', job: Job, config: VoiceConfig, toApp: boolean, decision?: TargetDecision, entry?: SessionEntry | null, fallback?: { reply: string, clean: boolean, progress?: boolean } }
   *   | { kind: 'approval', line: string, harness: string, switches: ReturnType<DaemonDeps['loadSwitches']>, decision?: TargetDecision, entry?: SessionEntry | null }
   *   | { kind: 'bubble', reply: string, clean?: boolean, harness: string, config: VoiceConfig, progress?: boolean, toApp?: boolean, decision?: TargetDecision, entry?: SessionEntry | null, reason?: 'voice-off' | 'engine-down' | 'tts-failed' }} Task
   * @typedef {import('./runner.js').RunContext<Task>} RunContext
   */

  /**
   * A partial synthesis can already have sent PCM. Drain the sink before reporting failure.
   * @param {Job} job @param {VoiceConfig} config @param {boolean} toApp @param {RunContext} ctx
   * @param {TargetDecision} [decision] @param {SessionEntry | null} [entry] @param {() => void} [onRemoteDrop]
   */
  async function play(job, config, toApp, ctx, decision, entry, onRemoteDrop) {
    const sink = buildSink(config, toApp, decision, entry, onRemoteDrop);
    ctx.onCancel(() => sink.stop());
    let played = false;
    let inboxRate = 0;
    let mixedRates = false;
    const result = await deps
      .speak(job, config, {
        play: (pcm, rate) => {
          // A live sink ends its current segment on a rate change. An inbox
          // reply must remain a single complete clip or fall back to its caption.
          if (decision?.action === 'inbox') {
            if (inboxRate && inboxRate !== rate) {
              mixedRates = true;
              sink.stop();
              return;
            }
            if (mixedRates) return;
            inboxRate = rate;
          }
          if (pcm.length) played = true;
          sink.play(pcm, rate);
        },
        onLine: (input) =>
          sink.line?.(
            Array.isArray(job.tags) ? displayLine(input, job.tags[0] ?? null) : input,
            job.cue
          ),
        isAlive: job.tags
          ? ctx.isAlive
          : () => ctx.isAlive() && automatic() && stillCurrent(decision),
        log,
      })
      .catch((error) => {
        if (decision?.action !== 'inbox') throw error;
        return false;
      });
    if (
      !ctx.isAlive() ||
      !stillCurrent(decision) ||
      (decision?.action === 'inbox' && (mixedRates || result === false))
    ) {
      sink.stop();
      return false;
    }
    try {
      await sink.finish();
    } catch (error) {
      log(`playback: ${error instanceof Error ? error.message : error}`);
      return false;
    }
    // Keep automatic text visible if an optional voice is unavailable.
    // Don't display a second copy when audio has already started.
    if (
      !played &&
      result === false &&
      toApp &&
      config.language !== 'ja' &&
      !job.tags &&
      (job.progress || job.reply)
    ) {
      const visible = () => {
        const flags = deps.loadSwitches();
        return ctx.isAlive() && !flags.control && flags.avatar && flags.bubble !== false;
      };
      if (visible())
        await showLines(
          job.requests.map((text) => ({ text, tag: null })),
          { send: deps.app.send, isAlive: visible }
        );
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
  async function announce({ line, harness, switches, decision, entry }, ctx) {
    // Wait inside the cancellable job so the event queue can still accept newer replies.
    let toApp = false;
    const wantLocalAvatar = switches.avatar && (!decision || decision.showLocalAvatar);
    if (wantLocalAvatar) {
      toApp = await waitForAvatar(() => ctx.isAlive() && stillCurrent(decision));
      if (!ctx.isAlive() || !automatic() || !stillCurrent(decision)) return;
      if (toApp) void deps.app.send({ hook: 'approval' });
    }
    const localBubble = toApp && switches.bubble !== false;
    const remoteWant = Boolean(decision && (decision.playRemote || decision.showRemoteAvatar));
    const remoteBubble = remoteWant && switches.bubble !== false;
    let remoteDropped = false;
    if (switches.voice && deps.loadSwitches().voice) {
      const config = { ...deps.loadVoiceConfig(), style: null };
      if (await upOrStart(config.port, !(localBubble || remoteBubble))) {
        if (!ctx.isAlive() || !automatic() || !stillCurrent(decision)) return;
        if (deps.loadSwitches().voice) {
          log(`${harness} approval: speaking`);
          if (
            await play({ requests: [line], harness }, config, toApp, ctx, decision, entry, () => {
              remoteDropped = true;
            })
          )
            return;
        }
      } else {
        log(`${harness} approval: engine down`);
      }
    }
    if (!ctx.isAlive() || !stillCurrent(decision)) return;
    const current = deps.loadSwitches();
    if (current.control || current.bubble === false) return;
    if (remoteBubble && !remoteDropped && (current.voice || current.avatar)) {
      emitRemoteCaptions([{ text: line, tag: null }], 'approval-fallback', decision, entry);
    }
    if (localBubble && current.avatar) {
      log(`${harness} approval: dialogue box`);
      await showLines([{ text: line, tag: null }], { send: deps.app.send, isAlive: ctx.isAlive });
    }
  }

  const runner = createRunner({
    /** @param {Task} task */
    run: async (task, ctx) => {
      activeCompanion = task.decision ?? null;
      try {
        if (task.kind === 'approval') return await announce(task, ctx);
        if (task.kind === 'bubble') {
          const lines = await (deps.bubble ?? bubbleLines)(task.reply, task.config, {
            harness: task.harness,
            log,
            progress: task.progress,
            clean: task.clean === true,
          });
          if (!ctx.isAlive() || !automatic() || !stillCurrent(task.decision)) return;
          emitRemoteCaptions(lines, task.reason ?? 'voice-off', task.decision, task.entry);
          if (task.toApp !== false) {
            await showLines(lines, {
              send: deps.app.send,
              isAlive: () => ctx.isAlive() && automatic() && stillCurrent(task.decision),
            });
          }
          return;
        }
        let remoteDropped = false;
        const ok = await play(
          task.job,
          task.config,
          task.toApp,
          ctx,
          task.decision,
          task.entry,
          () => {
            remoteDropped = true;
          }
        );
        if (
          !ok &&
          !remoteDropped &&
          ctx.isAlive() &&
          automatic() &&
          stillCurrent(task.decision) &&
          task.fallback &&
          task.decision &&
          (task.decision.playRemote || task.decision.showRemoteAvatar)
        ) {
          const cur = deps.loadSwitches();
          if (cur.bubble !== false && (cur.voice || cur.avatar)) {
            const lines = await (deps.bubble ?? bubbleLines)(task.fallback.reply, task.config, {
              harness: task.job.harness,
              log,
              progress: task.fallback.progress,
              clean: task.fallback.clean,
            });
            if (ctx.isAlive() && automatic() && stillCurrent(task.decision)) {
              emitRemoteCaptions(lines, 'tts-failed', task.decision, task.entry);
            }
          }
        }
        return ok;
      } finally {
        // Cancellation can finish after a newer job has already started.
        if (activeCompanion === task.decision) activeCompanion = null;
      }
    },
    log,
    onIdle: () => armIdle(),
  });

  function armIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (queued > 0) armIdle();
      else if (!runner.busy) deps.onIdleExit();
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

  /** @param {DaemonEvent} input @param {CompanionPolicy} arrival @param {number} generation
   * @param {boolean} delayed @param {Admission|null} admission */
  async function handle(input, arrival, generation, delayed, admission) {
    const active = () => generation === playbackGeneration && automatic();
    const switches = deps.loadSwitches();
    if (switches.control || (!switches.voice && !switches.avatar)) return;
    const row = sessions.observe(input, now());
    const entry =
      row && (admission || delayed)
        ? {
            ...row,
            audience: admission?.audience,
            shareId: admission?.shareId,
            captionsAtAdmission: arrival.captions,
          }
        : row;
    // Discovery belongs to admission. Re-observing a queued private message
    // after automatic sharing was enabled can publish work retroactively.
    await refreshCompanion(admission ? null : entry);
    if (!active()) return;
    const { policy, decision } = evaluate(input, entry);
    // A later policy may narrow the original audience but may never widen it.
    // A cached poll alone is not authoritative for an idle producer.
    if (delayed || admission) {
      if (
        policy.route !== 'hold' &&
        (arrival.route !== policy.route || arrival.routeGen !== policy.routeGen)
      )
        return;
      if (entry && (arrival.enabled || admission)) {
        const previouslyShared = arrival.sharedSessions.includes(entry.key);
        const discovered =
          !admission && arrival.autoShareNew && !arrival.excludedSessions.includes(entry.key);
        if (!previouslyShared && !discovered) {
          if (policy.route !== 'pc') return;
          decision.shareState = false;
          decision.showRemoteAvatar = false;
        }
        if (
          decision.playRemote &&
          arrival.selectionMode !== 'all-shared' &&
          arrival.selectedSession !== entry.key
        )
          return;
      }
    }
    if (input.event === 'stop' && (arrival.route === 'hold' || decision.action === 'inbox')) {
      // Refresh may complete after an engine wait or a change of sharing.
      // Never turn an earlier withheld event into a live or newly shared reply.
      const before = decideTarget(input, arrival);
      if (
        generation !== playbackGeneration ||
        (arrival.route === 'hold' &&
          (arrival.routeGen !== policy.routeGen || policy.route !== 'hold')) ||
        (before.action !== 'hold' && before.action !== 'remote-audio')
      )
        return;
    }
    const activeDecision = deps.companion ? decision : undefined;
    if (policy.enabled) {
      if (decision.action === 'drop') return;
      if (decision.action === 'state-only' || decision.action === 'hold') {
        emitState(input, decision, entry);
        return;
      }
    }
    const buffering = decision.action === 'inbox';
    const remoteActive = policy.enabled && (decision.playRemote || decision.showRemoteAvatar);
    if (input.event === 'approval') {
      emitState(input, decision, entry);
      const harness = input.harness ?? 'claude';
      await start({
        kind: 'approval',
        line: approvalLine(input.raw, harness, deps.loadVoiceConfig().language),
        harness,
        switches,
        decision: activeDecision,
        entry,
      });
      return;
    }
    const wantLocalApp = switches.avatar && decision.showLocalAvatar;
    const toApp = wantLocalApp ? await deps.app.ensure() : false;
    if (!active() || !stillCurrent(activeDecision)) return;
    const hook = toApp ? toolHook(input) : null;
    if (hook) void deps.app.send({ hook });
    emitState(input, decision, entry);
    // A priority request may have overtaken the engine wait of an earlier
    // session. Run it first, then prepare this muted reply for the inbox.
    // Each queued handler owns its writer and can be consumed only once.
    if (
      input.event === 'stop' &&
      !buffering &&
      decision.playRemote &&
      muted(decision.sessionKey) &&
      queuedApprovals.size
    ) {
      for (const announceFirst of queuedApprovals) await announceFirst();
      if (generation !== playbackGeneration || !active() || !stillCurrent(activeDecision)) return;
    }
    const early = input.event === 'pre_tool';
    const remoteCaptionReady = remoteActive && (switches.voice || switches.avatar);
    if ((queuedApprovals.size && !buffering) || (!switches.voice && !toApp && !remoteCaptionReady))
      return;
    // The completed Codex commentary is often available before a slow
    // tool starts. The normal post-tool hook covers late arrivals.
    if (early && (!input.progressNote || !switches.voice || switches.progress === false)) return;
    const config = deps.loadVoiceConfig();
    const bubbleOn = switches.bubble !== false;
    const progressOn =
      typeof switches.progress === 'boolean'
        ? switches.progress
        : Boolean(config.progress?.enabled);
    if (early && (!progressOn || config.language === 'ja')) return;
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
    async function start(task) {
      // Serialize synthesis. The bridge queues output per phone, so a
      // paused device does not hold up a muted reply or another listener.
      if (decision.playRemote && !buffering) {
        if (runner.busy || orderedPlayback(getPolicy())) await refreshCompanion();
        if (
          runner.busy &&
          (orderedPlayback(getPolicy()) ||
            muted(decision.sessionKey) ||
            muted(activeCompanion?.sessionKey))
        ) {
          await runner.whenIdle();
          await refreshCompanion();
        }
        while (
          orderedPlayback(getPolicy()) &&
          decision.sessionKey &&
          deps.companion?.playbackBusy?.(decision.sessionKey) &&
          !deps.companion.canQueuePlayback?.()
        ) {
          if (!active() || !stillCurrent(activeDecision)) return;
          await new Promise((resolve) => setTimeout(resolve, 150));
          await refreshCompanion();
        }
      }
      const current = deps.loadSwitches();
      if (
        generation !== playbackGeneration ||
        current.control ||
        !stillCurrent(activeDecision) ||
        (!current.voice && !current.avatar) ||
        (task.kind === 'speak' && !current.voice) ||
        (task.kind === 'bubble' && current.bubble === false)
      )
        return;
      if (task.kind === 'approval') {
        void runner.start(task);
        return;
      }
      const id = input.writerId;
      input.writerId = undefined;
      if (!buffering) {
        void runner.start(task).finally(() => releaseWriter(id));
        return;
      }
      // Hold a queue slot until this asynchronous inbox job has drained.
      queued++;
      inboxTail = inboxTail
        .then(async () => {
          const current = deps.loadSwitches();
          if (generation !== playbackGeneration || current.control || !stillCurrent(activeDecision))
            return;
          if (
            task.kind === 'speak'
              ? !current.voice
              : (!current.voice && !current.avatar) || current.bubble === false
          )
            return;
          await runner.start(task);
        })
        .catch(() => log('offline reply failed'))
        .finally(() => {
          queued--;
          void releaseWriter(id);
        });
    }

    if (early || input.event === 'post_tool') {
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
      if (!switches.voice && (!bubbleOn || (!toApp && !remoteCaptionReady))) {
        if (progressOn) log(`${input.harness} ${input.event}: output off`);
        return;
      }
      const picked = selectProgress(input, effectiveConfig, {
        isPlaying: () => runner.busy,
        readState,
      });
      if (!picked.ok) {
        log(`${input.harness} ${input.event}: ${picked.reason}`);
        return;
      }
      let progressReason = /** @type {'voice-off' | 'engine-down'} */ ('voice-off');
      if (switches.voice) {
        // English and Mandarin progress do not need the local speech engine.
        const up =
          config.language !== 'ja' ||
          (await replyEngine(effectiveConfig.port, decision.sessionKey));
        if (queuedApprovals.size || !active() || !stillCurrent(activeDecision)) return;
        if (up) {
          writeState({ lastId: picked.key, lastAt: picked.now });
          await start({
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
            decision: activeDecision,
            entry,
            fallback: { reply: picked.redacted, clean: picked.clean, progress: true },
          });
          log(`${input.harness} ${input.event}: speaking`);
          return;
        }
        progressReason = 'engine-down';
        log(`${input.harness} ${input.event}: engine down`);
      }
      if (!bubbleOn || (!toApp && !remoteCaptionReady)) return;
      writeState({ lastId: picked.key, lastAt: picked.now });
      await start({
        kind: 'bubble',
        reply: picked.redacted,
        clean: picked.clean,
        harness: input.harness ?? 'claude',
        config: effectiveConfig,
        progress: true,
        toApp,
        decision: activeDecision,
        entry,
        reason: progressReason,
      });
      log(`${input.harness} ${input.event}: dialogue box`);
      return;
    }

    let reason = 'voice off';
    if (switches.voice) {
      let dispatch = Promise.resolve();
      const result = await handleStop(input, effectiveConfig, {
        up: buffering ? upOrStart : (port) => replyEngine(port, decision.sessionKey),
        start: (job) => {
          dispatch = start({
            kind: 'speak',
            job,
            config: effectiveConfig,
            toApp,
            decision: activeDecision,
            entry,
            // The hook already selected and redacted this exact reply for synthesis.
            ...(job.reply ? { fallback: { reply: job.reply, clean: job.clean === true } } : {}),
          });
        },
      });
      await dispatch;
      if ((queuedApprovals.size && !buffering) || !active() || !stillCurrent(activeDecision))
        return;
      log(`${input.harness} ${input.event}: ${result.spoken ? 'speaking' : result.reason}`);
      if (result.spoken) return;
      reason = result.reason ?? '';
    }
    // No voice (switched off, or the engine is down): the reply goes to the dialogue box / remote captions when on.
    if (
      !bubbleOn ||
      (!toApp && !remoteCaptionReady) ||
      (reason !== 'voice off' && reason !== 'engine down')
    )
      return;
    const reply = replyOf(input);
    if (!reply) return;
    const redacted = redactReply(reply, config.language !== 'ja');
    await start({
      kind: 'bubble',
      reply: redacted,
      clean: redacted === reply,
      harness: input.harness ?? 'claude',
      config: effectiveConfig,
      toApp,
      decision: activeDecision,
      entry,
      reason: reason === 'engine down' ? 'engine-down' : 'voice-off',
    });
    log(`${input.harness} stop: dialogue box`);
  }

  armIdle();
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let companionPollTimer;
  if (deps.companion?.refreshPolicy) {
    companionPollTimer = setInterval(() => {
      if (runner.busy || getPolicy().enabled) void refreshCompanion();
    }, deps.companionPollMs ?? 1500);
    companionPollTimer.unref?.();
  }
  return {
    /**
     * Queues one hook event and answers at once; events are handled in arrival order.
     * @param {unknown} body
     */
    event(body) {
      if (isObject(body) && body.event === 'warmup') {
        try {
          const flags = deps.loadSwitches();
          if (flags.voice && !flags.control && !runner.busy) {
            armIdle();
            void warmVoice(deps.loadVoiceConfig()).catch(() => log('voice warmup unavailable'));
          }
        } catch {
          log('voice warmup unavailable');
        }
        return { ok: true };
      }
      const input = toHookInput(body);
      if (!input) return { ok: false, error: 'not a hook event' };
      const flags = deps.loadSwitches();
      if (flags.control) {
        log(`${input.harness} ${input.event}: control mode`);
        void releaseWriter(input.writerId);
        return { ok: true };
      }
      if (!deps.companion?.refreshPolicy && getPolicy().enabled) {
        const switches = deps.loadSwitches();
        const { decision, entry } = evaluate(input);
        if (decision.action === 'drop') {
          void releaseWriter(input.writerId);
          return { ok: true };
        }
        if (decision.action === 'state-only' || decision.action === 'hold') {
          if (switches.voice || switches.avatar) emitState(input, decision, entry);
          void releaseWriter(input.writerId);
          return { ok: true };
        }
      }
      // A matching native reply takes the bridge's existing place in the queue.
      const full = queued >= MAX_QUEUE;
      const arrival = getPolicy();
      const generation = playbackGeneration;
      const selected = selectEvent(input, full);
      if (!selected) return { ok: true };
      if (full) return { ok: false, error: 'daemon queue full' };
      const delayed = queued > 0;
      const key = sessionKey(input);
      // Start discovery before a previous engine or playback wait. The
      // private bridge returns the listeners allowed to hear this event.
      const admission =
        key && deps.companion?.admit
          ? deps.companion.admit({ key, label: sessionLabel(input) }).catch(() => null)
          : null;
      let pending = true;
      async function runEvent() {
        if (!pending) return;
        pending = false;
        queuedApprovals.delete(runEvent);
        const event = await selected;
        if (!event) return;
        try {
          let admitted = admission ? await admission : null;
          if (generation !== playbackGeneration) return;
          if (admission && !admitted) {
            // A failed discovery carries no right to forward or rediscover
            // this hook. Preserve PC-only output when still on the same route.
            if (arrival.route !== 'pc') return;
            admitted = {
              policy: { ...arrival, sharedSessions: [], autoShareNew: false },
              audience: [],
            };
          }
          await handle(event, admitted?.policy ?? arrival, generation, delayed, admitted);
        } finally {
          void releaseWriter(event.writerId);
        }
      }
      if (input.event === 'approval') {
        /** @param {CompanionPolicy} p @param {boolean} ordered @param {boolean} connected */
        const considerPriority = (p, ordered, connected) => {
          if (!pending || generation !== playbackGeneration) return;
          if (p.enabled && p.route !== 'pc') {
            if (!delayed || p.route === 'hold') return;
            const target = decideTarget(input, p, { phoneConnected: connected });
            if (
              !(target.playRemote || target.playLocal) ||
              (target.playRemote && ordered && p.selectionMode === 'all-shared') ||
              muted(target.sessionKey) ||
              muted(pendingReplyKey)
            )
              return;
          }
          queuedApprovals.add(runEvent);
          interruptReply?.();
        };
        if (admission) {
          // A cached PC route can outlive a completed handoff. Resolve the
          // same admission as the reply before allowing any interruption.
          void admission.then((a) => {
            if (a)
              considerPriority(
                a.policy,
                a.orderedPlayback ?? Boolean(deps.companion?.orderedPlayback?.()),
                a.connected ?? true
              );
          });
        } else if (!arrival.enabled || arrival.route === 'pc')
          considerPriority(arrival, false, false);
        else if (delayed && (arrival.route === 'phone' || arrival.route === 'both')) {
          void refreshCompanion(sessions.observe(input, now())).then(() =>
            considerPriority(
              getPolicy(),
              Boolean(deps.companion?.orderedPlayback?.()),
              deps.companion?.isConnected?.() ?? true
            )
          );
        }
      }
      // Codex can append a final reply or start another turn as soon as this event is acknowledged.
      if (input.harness === 'codex') {
        if (input.event === 'post_tool') input.progressNote = progressOf(input);
        if (input.event === 'pre_tool') {
          // Snapshot before the tool can advance the transcript. A null
          // snapshot must never be replaced by a later note in the queue.
          input.progressNote = null;
          if (flags.voice && flags.progress !== false) {
            try {
              if (deps.loadVoiceConfig().language !== 'ja') input.progressNote = progressOf(input);
            } catch {
              log('codex pre_tool: progress unavailable');
            }
          }
        }
      }
      armIdle();
      queued++;
      queue = queue
        .then(runEvent)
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
     * @param {boolean} [preview] Voice test for a selected non-Japanese language.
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
      if (preview && body.cue !== undefined) {
        return Promise.resolve({
          ok: false,
          error: 'Voice preview does not accept a cue',
          fix: 'use say in control mode',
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
      if (preview && (config.language === 'ja' || !parsed.requests.length)) {
        return Promise.resolve({
          ok: false,
          error: 'Voice preview unavailable',
          fix: 'select en or zh and provide a spoken line',
        });
      }
      const cue = /** @type {string | null | undefined} */ (body.cue);
      const job = {
        requests: parsed.requests,
        tags: parsed.requests.map(() => parsed.tag),
        harness: 'say',
        ...(cue !== undefined && { cue }),
      };
      const generation = playbackGeneration;
      const activeSwitches = () => {
        if (generation !== playbackGeneration) return null;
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
            const up = await sayEngine(config);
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
    settled: async () => {
      await queue;
      await inboxTail;
    },
    syncCompanionPolicy,
    sessions: () => sessions.list(),
    stop() {
      stopEnglish();
      playbackGeneration++;
      interruptReply?.();
      for (const cancel of waiting) cancel();
      runner.cancel();
      return { ok: true };
    },
    status() {
      return {
        ok: true,
        pid: process.pid,
        daemonId,
        speaking: runner.busy,
        switches: deps.loadSwitches(),
      };
    },
    close() {
      stopEnglish();
      playbackGeneration++;
      interruptReply?.();
      clearTimeout(idleTimer);
      clearInterval(companionPollTimer);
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
 * POST /v1/voice-test (selected English or Mandarin voice), GET /v1/status,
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
    if (route === 'POST /v1/say' || route === 'POST /v1/voice-test') {
      const body = await readJson(req);
      if (body === undefined)
        return sendJson(res, 400, { ok: false, error: 'invalid or too large' });
      let answer;
      try {
        answer = await daemon.say(body, route === 'POST /v1/voice-test');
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
  // Allow the bridge to observe this same pipe through the bounded final Codex RPCs.
  server.keepAliveTimeout = 15_000;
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
