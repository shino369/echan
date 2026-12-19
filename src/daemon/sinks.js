// Where a reply's audio goes. Voice only: ffplay (or the configured player) reading s16le PCM on
// stdin, started on the first sentence and fed silence between sentences (kyoten-voice's player).
import { spawn as nodeSpawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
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
 *   socketPath: string, log: (line: string) => void, fallback: () => Sink,
 *   request?: typeof clientRequest, token?: string | null,
 * }} deps
 * @returns {Sink}
 */
export function appSink({ socketPath, log, fallback, request = clientRequest, token }) {
  const generation = `echan-${process.pid}-${++streams}`;
  const abort = new AbortController();
  /** @type {PassThrough | null} */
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
      const source = /** @type {PassThrough} */ (stream);
      if (source.readableLength < samples * 2) failure = reason;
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
    stream = new PassThrough();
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
      if (dead || (rate && r !== rate)) {
        if (!dead && stream) {
          stream.end();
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
          offset: samples,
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
      /** @type {PassThrough} */ (stream).write(pcm);
      written.push(pcm);
      samples += pcm.length / 2;
    },
    finish: async () => {
      if (stopped) return;
      stream?.end();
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
  const playback = lazyPlayer((rate) => {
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
  }, config.leadMs);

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
