// Where a reply's audio goes. Voice only: ffplay (or the configured player) reading s16le PCM on
// stdin, started on the first sentence and fed silence between sentences (kyoten-voice's player).
import { spawn as nodeSpawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { request as clientRequest } from '../shared/client.js';
import { lazyPlayer, playerArgs } from '../voice/say.js';

/**
 * @typedef {{
 *   play: (pcm: Buffer, rate: number) => void,
 *   line?: (input: string, cue?: string | null) => void,
 *   finish: () => Promise<void>,
 *   stop: () => void,
 * }} Sink
 */

let streams = 0;

/**
 * Avatar on: the reply's audio as one /v1/audio stream to the app (lip sync, mute in the tray),
 * and each line as a /v1/chunk at the sample its take starts, so the dialogue box and the tag's
 * cue land with the voice. When the app refuses or goes away, the rest plays through `fallback`.
 *
 * @param {{
 *   socketPath: string, log: (line: string) => void, fallback: () => Sink, leadMs?: number,
 *   request?: typeof clientRequest, token?: string | null,
 * }} deps
 * @returns {Sink}
 */
export function appSink({ socketPath, log, fallback, request = clientRequest, token, leadMs = 0 }) {
  const generation = `echan-${process.pid}-${++streams}`;
  const abort = new AbortController();
  /** @type {Readable | null} */
  let stream = null;
  /** @type {Promise<void>} */
  let done = Promise.resolve();
  /** @type {Sink | null} */
  let other = null;
  /** @type {string | null} */
  let pending = null;
  /** An explicit cue for the pending line: undefined keeps the tag's cue, null plays none. */
  /** @type {string | null | undefined} */
  let pendingCue;
  /** @type {Buffer[]} PCM written to the app stream, replayed if it reads the stream and refuses. */
  let written = [];
  let samples = 0;
  let leadSamples = 0;
  let rate = 0;
  let dead = false;
  /** @type {Error | undefined} */
  let failure;
  let stopped = false;

  /**
   * @param {unknown} error
   * @param {boolean} [replayAll] the app answered non-200 without starting playback
   */
  const lost = (error, replayAll = false) => {
    const reason = error instanceof Error ? error : new Error(String(error));
    // A rate change handed later takes to the player, but the first stream still failed.
    if (!stream) failure = reason;
    if (stopped || dead) return;
    dead = true;
    abort.abort();
    log(`app audio: ${reason.message}; the player takes over`);
    if (replayAll) {
      // The app read the stream before refusing to play, so replay every PCM write.
      other ??= fallback();
      for (const buf of written) other.play(buf, rate);
    } else {
      // A connection failure leaves the unread buffered PCM; already-sent PCM may have played.
      const source = /** @type {Readable} */ (stream);
      // The fallback provides its own lead. Discard only unread padding, never speech.
      const padding = source.readableLength - samples * 2;
      if (padding > 0) source.read(padding);
      if (padding < 0) failure = reason;
      /** @type {Buffer[]} */
      const unread = [];
      let chunk = /** @type {Buffer | null} */ (source.read());
      while (chunk !== null) {
        unread.push(chunk);
        chunk = /** @type {Buffer | null} */ (source.read());
      }
      other ??= fallback();
      for (const buf of unread) other.play(buf, rate);
    }
    written = [];
    stream?.destroy();
  };

  /** @param {number} r */
  function open(r) {
    rate = r;
    // Keep pending PCM in one readable queue, including writes above its high-water mark.
    stream = new Readable({ read() {} });
    // Warm up the device once per stream. The renderer clocks cues in PCM samples.
    if (Number.isFinite(leadMs) && leadMs > 0) {
      leadSamples = Math.round((Math.min(leadMs, 30000) * rate) / 1000);
      stream.push(Buffer.alloc(leadSamples * 2));
    }
    const query = new URLSearchParams({ rate: String(r), generation });
    done = request({
      socketPath,
      path: `/v1/audio?${query}`,
      method: 'POST',
      stream,
      signal: abort.signal,
      token,
    }).then((res) => {
      if (res.status !== 200) {
        lost(new Error(res.json?.error ?? `HTTP ${res.status}`), res.json?.audioStarted !== true);
      } else {
        written = [];
      }
    }, lost);
  }

  return {
    line: (input, cue) => {
      pending = input;
      pendingCue = cue;
    },
    play: (pcm, r) => {
      if (stopped) return;
      // Match the desktop relay's rate range before allocating the device lead.
      if (!Number.isInteger(r) || r < 8000 || r > 96000)
        throw new RangeError('Invalid PCM sample rate');
      if (dead || (rate && r !== rate)) {
        if (!dead && stream) {
          stream.push(null);
          stream = null;
          dead = true;
          written = [];
        }
        other ??= fallback();
        if (pending !== null) other.line?.(pending);
        pending = null;
        pendingCue = undefined;
        return other.play(pcm, r);
      }
      if (!stream) open(r);
      if (pending !== null) {
        const json = {
          generation,
          offset: leadSamples + samples,
          text: pending,
          ...(pendingCue !== undefined && { cue: pendingCue }),
        };
        pending = null;
        pendingCue = undefined;
        request({
          socketPath,
          path: '/v1/chunk',
          method: 'POST',
          json,
          signal: abort.signal,
          token,
        }).catch(lost);
      }
      /** @type {Readable} */ (stream).push(pcm);
      written.push(pcm);
      samples += pcm.length / 2;
    },
    finish: async () => {
      if (stopped) return;
      stream?.push(null);
      await done;
      await other?.finish();
      if (failure) throw failure;
    },
    stop: () => {
      stopped = true;
      abort.abort();
      stream?.destroy();
      other?.stop();
    },
  };
}

/**
 * @param {{ player?: string[] | null, leadMs: number }} config
 * @param {{ spawn?: typeof nodeSpawn, log: (line: string) => void }} deps
 * @returns {Sink}
 */
export function playerSink(config, { spawn = nodeSpawn, log }) {
  /** @type {import('node:child_process').ChildProcess | null} */
  let child = null;
  /** @type {Promise<void>} */
  let closed = Promise.resolve();
  /** @type {Error | undefined} */
  let failure;
  let stopped = false;
  const playback = lazyPlayer(
    (rate) => {
      const [cmd, args] = playerArgs(config.player ?? null, rate);
      const proc = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
      child = proc;
      proc.on('error', (error) => {
        failure ??= error;
        log(`player: ${error.message}`);
      });
      proc.stdin?.on('error', (error) => {
        failure ??= error;
        log(`player input: ${error.message}`);
      });
      closed = new Promise((resolve) => {
        proc.once('close', (code, signal) => {
          if (code !== 0) failure ??= new Error(`player exited with ${signal ?? code}`);
          playback.stop();
          resolve();
        });
      });
      return { write: (pcm) => proc.stdin?.write(pcm) };
    },
    Number.isFinite(config.leadMs) ? Math.min(config.leadMs, 30000) : 0
  );

  return {
    play: (pcm, rate) => {
      if (!stopped) playback.play(pcm, rate);
    },
    finish: async () => {
      if (stopped) return;
      playback.finish();
      child?.stdin?.end();
      await closed;
      if (!stopped && failure) throw failure;
    },
    stop: () => {
      stopped = true;
      playback.stop();
      child?.kill();
    },
  };
}

let remoteStreams = 0;
const LEADING_TAG = /^\[[^\]\n]*\]/;

/**
 * @typedef {{
 *   begin: (meta: { generation: string, routeGen: number, sessionId: string, rate: number }) => void | Promise<void>,
 *   line: (event: { generation: string, routeGen: number, sessionId: string, offset: number, text: string | null, tag?: string | null, cue?: string | null }) => void | Promise<void>,
 *   audio: (frame: { generation: string, routeGen: number, sessionId: string, seq: number, pcm: Buffer, rate: number }) => void | Promise<void>,
 *   end: (meta: { generation: string, routeGen: number, sessionId: string, totalSamples: number }) => void | Promise<void>,
 *   cancel: (meta: { generation: string, routeGen: number, sessionId: string }) => void | Promise<void>,
 * }} RemoteAudioTransport
 */

/**
 * Remote companion sink: streams PCM and sample-aligned lines to the companion bridge with zero
 * local fallback. On sample-rate change, ends the previous generation and starts a new remote
 * stream at the new rate. On any transport error, invokes `onDrop` once and discards remaining
 * audio without ever touching local speakers.
 * @param {{
 *   transport: RemoteAudioTransport,
 *   sessionId: string,
 *   routeGen: number,
 *   captions?: boolean,
 *   log: (line: string) => void,
 *   onDrop?: (reason: Error) => void,
 * }} deps
 * @returns {Sink}
 */
export function remoteSink({ transport, sessionId, routeGen, captions = true, log, onDrop }) {
  /** @type {string | null} */
  let generation = null;
  /** @type {string | null} */
  let activeGen = null;
  let rate = 0;
  let samples = 0;
  let seq = 0;
  /** @type {string | null} */
  let pendingText = null;
  /** @type {string | null | undefined} */
  let pendingCue;
  let stopped = false;
  let dead = false;
  /** @type {Error | undefined} */
  let failure;
  /** @type {Promise<void>} */
  let chain = Promise.resolve();

  function cancelActive() {
    const gen = activeGen;
    activeGen = null;
    if (gen) {
      void Promise.resolve()
        .then(() => transport.cancel({ generation: gen, routeGen, sessionId }))
        .catch(() => {});
    }
  }

  /** @param {unknown} error */
  function fail(error) {
    if (stopped) return;
    dead = true;
    cancelActive();
    failure = error instanceof Error ? error : new Error(String(error));
    log(`remote audio: ${failure.message}`);
    onDrop?.(failure);
  }

  /** @param {() => void | Promise<void>} step */
  function enqueue(step) {
    chain = chain.then(async () => {
      if (stopped || dead) return;
      try {
        await step();
      } catch (error) {
        fail(error);
      }
    });
  }

  /** @param {number} r */
  function open(r) {
    const nextGen = `remote-${process.pid}-${++remoteStreams}`;
    generation = nextGen;
    rate = r;
    samples = 0;
    seq = 0;
    enqueue(async () => {
      try {
        await transport.begin({ generation: nextGen, routeGen, sessionId, rate: r });
      } finally {
        // Cancel only after begin settles, even when its acknowledgement was lost.
        activeGen = nextGen;
        if (stopped) cancelActive();
      }
    });
  }

  return {
    line: (input, cue) => {
      pendingText = input;
      pendingCue = cue;
    },
    play: (pcm, r) => {
      if (stopped || dead) return;
      if (generation && rate && r !== rate) {
        const prevGen = generation;
        const prevSamples = samples;
        enqueue(async () => {
          await transport.end({
            generation: prevGen,
            routeGen,
            sessionId,
            totalSamples: prevSamples,
          });
          activeGen = null;
        });
        open(r);
      } else if (!generation) {
        open(r);
      }
      const gen = /** @type {string} */ (generation);
      if (pendingText !== null) {
        const lead = pendingText.match(LEADING_TAG)?.[0];
        const text = captions ? pendingText : null;
        const cue = pendingCue;
        const offset = samples;
        pendingText = null;
        pendingCue = undefined;
        enqueue(() =>
          transport.line({
            generation: gen,
            routeGen,
            sessionId,
            offset,
            text,
            ...(lead ? { tag: lead } : {}),
            ...(cue !== undefined && { cue }),
          })
        );
      }
      const frameSeq = seq++;
      samples += pcm.length / 2;
      enqueue(() =>
        transport.audio({ generation: gen, routeGen, sessionId, seq: frameSeq, pcm, rate: r })
      );
    },
    finish: async () => {
      if (stopped) return;
      if (generation && !dead) {
        const gen = generation;
        const totalSamples = samples;
        enqueue(async () => {
          await transport.end({ generation: gen, routeGen, sessionId, totalSamples });
          activeGen = null;
        });
      }
      await chain;
      if (!stopped && failure) throw failure;
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      cancelActive();
    },
  };
}

/**
 * Fans out a single TTS synthesis to a local sink and an optional remote sink (`Both` mode).
 * Remote failures are logged and isolated so local playback is never interrupted.
 * @param {Sink} local
 * @param {Sink | null | undefined} remote
 * @param {{ log: (line: string) => void }} deps
 * @returns {Sink}
 */
export function teeSink(local, remote, { log }) {
  let remoteAlive = Boolean(remote);

  /** @param {unknown} error */
  function dropRemote(error) {
    remoteAlive = false;
    log(`both remote: ${error instanceof Error ? error.message : String(error)}`);
    try {
      /** @type {Sink} */ (remote).stop();
    } catch {
      // ignore stop errors on an already failed remote sink
    }
  }

  return {
    line: (input, cue) => {
      local.line?.(input, cue);
      if (remoteAlive) {
        try {
          /** @type {Sink} */ (remote).line?.(input, cue);
        } catch (error) {
          dropRemote(error);
        }
      }
    },
    play: (pcm, rate) => {
      local.play(pcm, rate);
      if (remoteAlive) {
        try {
          /** @type {Sink} */ (remote).play(pcm, rate);
        } catch (error) {
          dropRemote(error);
        }
      }
    },
    finish: async () => {
      const remoteDone = remoteAlive
        ? Promise.resolve()
            .then(() => /** @type {Sink} */ (remote).finish())
            .catch(dropRemote)
        : Promise.resolve();
      await Promise.all([local.finish(), remoteDone]);
    },
    stop: () => {
      try {
        local.stop();
      } finally {
        if (remote) {
          remoteAlive = false;
          try {
            remote.stop();
          } catch {
            // ignore remote stop failure
          }
        }
      }
    },
  };
}
