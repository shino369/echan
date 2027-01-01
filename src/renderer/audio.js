// Plays PCM streams from the main process and listens to what is being heard for lip sync.
// Chunks are scheduled back to back as AudioBufferSourceNodes after a 100 ms lead; the stream
// clock says which sample plays now, and the analyser reads the window ending there.
import { ChunkSchedule } from '../shared/chunks.js';
import { LipSync, StreamClock, pcm16ToFloat } from '../shared/lipsync.js';

const LEAD = 0.1;
const WINDOW = 2048;

/**
 * @typedef {{
 *   id: number, rate: number, generation: string | null, clock: StreamClock, lip: LipSync, carry: Uint8Array,
 *   chunks: { start: number, samples: Float32Array }[], sources: AudioBufferSourceNode[],
 *   lineOffset: number, ended: boolean, finish: () => void, done: Promise<void>
 * }} Stream
 */

/**
 * @param {{
 *   muted: () => boolean,
 *   onChunk: (chunk: import('../shared/chunks.js').Chunk) => void,
 *   onEnd: () => void
 * }} options
 */
export function createAudio({ muted, onChunk, onEnd }) {
  const chunks = new ChunkSchedule();
  /** @type {AudioContext | null} */
  let ctx = null;
  /** @type {GainNode | null} */
  let gain = null;
  /** @type {Stream | null} */
  let stream = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let endTimer = null;

  function output() {
    if (!ctx) {
      ctx = new AudioContext();
      gain = ctx.createGain();
      gain.connect(ctx.destination);
    }
    if (ctx.state === 'suspended') void ctx.resume();
    return { ctx, gain: /** @type {GainNode} */ (gain) };
  }

  /** Stops the current stream at once. */
  function stop() {
    if (!stream) return;
    for (const source of stream.sources) {
      try {
        source.stop();
      } catch {
        // never started
      }
    }
    if (endTimer) clearTimeout(endTimer);
    endTimer = null;
    stream.finish();
    stream = null;
    onEnd();
  }

  /** @param {number} id @param {number} rate @param {string | null} generation */
  function start(id, rate, generation) {
    stop();
    chunks.start(generation);
    /** @type {() => void} */
    let finish = () => {};
    const done = new Promise((resolve) => (finish = () => resolve(undefined)));
    stream = {
      id,
      rate,
      generation,
      clock: new StreamClock(rate, LEAD),
      lip: new LipSync(rate),
      lineOffset: -1,
      carry: new Uint8Array(0),
      chunks: [],
      sources: [],
      ended: false,
      finish,
      done: /** @type {Promise<void>} */ (done),
    };
    output();
  }

  /** @param {number} id @param {Uint8Array} bytes */
  function data(id, bytes) {
    if (!stream || stream.id !== id) return;
    const { samples, rest } = pcm16ToFloat(bytes, stream.carry);
    stream.carry = rest;
    if (!samples.length) return;
    const { ctx: c, gain: g } = output();
    const buffer = c.createBuffer(1, samples.length, stream.rate);
    buffer.copyToChannel(samples, 0);
    const source = c.createBufferSource();
    source.buffer = buffer;
    source.connect(g);
    const first = stream.clock.total;
    source.start(stream.clock.schedule(samples.length, c.currentTime));
    stream.chunks.push({ start: first, samples });
    stream.sources.push(source);
    source.onended = () => {
      if (stream) stream.sources = stream.sources.filter((s) => s !== source);
    };
  }

  /** Resolves once everything sent so far has been heard (or the stream was replaced). @param {number} id */
  function end(id) {
    if (!stream || stream.id !== id) return Promise.resolve();
    const current = stream;
    current.ended = true;
    const wait = () => {
      if (stream !== current) return;
      const c = output().ctx;
      const left = current.clock.end - (c.currentTime - (c.outputLatency || 0));
      if (left <= 0) stop();
      else endTimer = setTimeout(wait, Math.min(250, left * 1000 + 20));
    };
    wait();
    return current.done;
  }

  /** @param {number} id */
  function abort(id) {
    if (stream && stream.id === id) stop();
  }

  /** The heard window for lip sync; null when nothing is playing. @param {number} dt */
  function speech(dt) {
    if (!stream || !ctx) return null;
    if (gain) gain.gain.value = muted() ? 0 : 1;
    const heard = ctx.currentTime - (ctx.outputLatency || 0);
    for (const chunk of chunks.due(stream.generation, stream.clock.position(heard))) {
      // Any accepted line ends the previous hint, even an unscoped
      // dialogue event. Only a matching stream can supply a new one.
      if (chunk.offset < stream.lineOffset) continue;
      stream.lineOffset = chunk.offset;
      const timed = stream.generation && stream.generation === chunk.generation;
      stream.lip.setLine(timed ? chunk.text : '');
      onChunk(chunk);
    }
    const at = stream.clock.sampleAt(heard);
    // Before the first sample (lead) or in an underrun gap the window is silent.
    const window = new Float32Array(WINDOW);
    if (at >= 0) {
      const from = at - WINDOW + 1;
      for (const chunk of stream.chunks) {
        const lo = Math.max(from, chunk.start);
        const hi = Math.min(at + 1, chunk.start + chunk.samples.length);
        if (lo < hi)
          window.set(chunk.samples.subarray(lo - chunk.start, hi - chunk.start), lo - from);
      }
      // Heard chunks older than the window are no longer needed.
      while (
        stream.chunks.length > 1 &&
        stream.chunks[0].start + stream.chunks[0].samples.length < from
      )
        stream.chunks.shift();
    }
    return stream.lip.analyze(window, dt);
  }

  /** @param {import('../shared/chunks.js').Chunk} chunk */
  function addChunk(chunk) {
    chunks.add(chunk);
  }

  return { start, data, end, abort, speech, addChunk };
}
