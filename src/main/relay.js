// Moves one /v1/audio stream to the renderer: start, data chunks, then a wait until the last
// sample has been heard. A client that goes away (kyoten-voice killed the player) aborts playback.
import { validGeneration } from '../shared/chunks.js';
import { MotionError } from '../shared/motions.js';

export const MAX_AUDIO_SECONDS = 30 * 60;
let nextId = 1;

/**
 * @typedef {{ type: 'start', id: number, rate: number, generation: string | null } | { type: 'data', id: number, bytes: Uint8Array } | { type: 'abort', id: number }} AudioMessage
 */

/**
 * @param {NodeJS.ReadableStream & { socket?: import('node:events').EventEmitter }} stream
 * @param {URLSearchParams} query
 * @param {{
 *   send: (msg: AudioMessage) => void,
 *   waitEnd: (id: number, timeoutMs: number) => Promise<unknown>,
 *   maxSeconds?: number
 * }} io
 */
export async function relayAudio(stream, query, { send, waitEnd, maxSeconds = MAX_AUDIO_SECONDS }) {
  const rate = Number(query.get('rate'));
  if (!Number.isInteger(rate) || rate < 8000 || rate > 96000) {
    stream.resume();
    throw new MotionError(
      `rate must be a whole number of Hz from 8000 to 96000, got "${query.get('rate') ?? ''}"`,
      'POST /v1/audio?rate=44100'
    );
  }
  const generation = query.get('generation');
  if (generation !== null && !validGeneration(generation)) {
    stream.resume();
    throw new MotionError(
      'generation must be a short id (letters, digits, . _ -)',
      'pass a short alphanumeric generation id (<= 128 chars)'
    );
  }
  const id = nextId++;
  let finished = false;
  const abort = () => {
    if (finished) return;
    finished = true;
    send({ type: 'abort', id });
  };
  stream.socket?.once('close', abort);
  send({ type: 'start', id, rate, generation });
  let bytes = 0;
  try {
    for await (const chunk of stream) {
      const part = /** @type {Buffer} */ (chunk);
      bytes += part.length;
      if (bytes > maxSeconds * rate * 2) {
        abort();
        throw new MotionError(
          `audio is longer than ${maxSeconds / 60} min`,
          'split the speech into shorter streams'
        );
      }
      send({ type: 'data', id, bytes: new Uint8Array(part) });
    }
    const seconds = bytes / 2 / rate;
    await waitEnd(id, Math.ceil(seconds * 1000) + 10000);
    return { ok: true, seconds };
  } catch (error) {
    abort();
    throw Object.assign(/** @type {{ audioStarted?: boolean }} */ (error), {
      audioStarted: true,
    });
  } finally {
    finished = true;
    stream.socket?.off('close', abort);
  }
}
