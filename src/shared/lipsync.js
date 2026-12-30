// Vowel lip sync from the samples being played, ported from the E-chan v2.2 viewer's microphone
// mode (LPC formants), plus the clock that maps audio-context time to stream samples.

export const BASE_FORMANTS = /** @type {const} */ ({
  a: [780, 1250],
  i: [290, 2300],
  u: [330, 1350],
  e: [480, 1900],
  o: [480, 850],
});
/** E-chan's voice sits above the base (adult) formants. */
export const FORMANT_SCALE = 1.15;
const VOWELS = /** @type {const} */ (['a', 'i', 'u', 'e', 'o']);
const GATE = 0.012;
// A line can name one unambiguous Japanese vowel. Never infer timing for
// ordinary words, mixed vowels or translations from dialogue text.
const KANA = [/^[あぁアァ]+$/, /^[いぃイィ]+$/, /^[うぅウゥ]+$/, /^[えぇエェ]+$/, /^[おぉオォ]+$/];

/**
 * Linear prediction coefficients by Levinson-Durbin, or null for silence.
 * @param {Float64Array} x @param {number} order
 */
function lpc(x, order) {
  const n = x.length;
  const r = new Float64Array(order + 1);
  for (let k = 0; k <= order; k++) {
    let s = 0;
    for (let i = k; i < n; i++) s += x[i] * x[i - k];
    r[k] = s;
  }
  if (r[0] < 1e-9) return null;
  r[0] *= 1.0001;
  const a = new Float64Array(order + 1);
  const t = new Float64Array(order + 1);
  a[0] = 1;
  let e = r[0];
  for (let i = 1; i <= order; i++) {
    let acc = r[i];
    for (let j = 1; j < i; j++) acc += a[j] * r[i - j];
    const k = -acc / e;
    t.set(a);
    for (let j = 1; j < i; j++) a[j] = t[j] + k * t[i - j];
    a[i] = k;
    e *= 1 - k * k;
    /* c8 ignore next -- a numerically unstable frame */
    if (e <= 0) return null;
  }
  return a;
}

/** Peaks of the LPC envelope between 150 and 3600 Hz as [frequency, power]. @param {Float64Array} a @param {number} fs */
function formants(a, fs) {
  const order = a.length - 1;
  /** @type {[number, number][]} */
  const peaks = [];
  let p2 = 0;
  let p1 = 0;
  for (let f = 150; f <= 3600; f += 25) {
    const w = (2 * Math.PI * f) / fs;
    let re = 1;
    let im = 0;
    for (let k = 1; k <= order; k++) {
      re += a[k] * Math.cos(k * w);
      im -= a[k] * Math.sin(k * w);
    }
    const p = 1 / (re * re + im * im);
    if (p1 > p2 && p1 >= p && f > 200) peaks.push([f - 25, p1]);
    p2 = p1;
    p1 = p;
  }
  return peaks;
}

/**
 * @typedef {{ open: number, vowels: Record<string, number> }} Speech
 */

export class LipSync {
  /** @param {number} rate sample rate of the windows passed to analyze() */
  constructor(rate) {
    this.rate = rate;
    this.decimate = Math.max(1, Math.round(rate / 11025));
    this.fs = rate / this.decimate;
    this.order = Math.round(this.fs / 1000) + 3;
    this.vol = 0;
    this.open = 0;
    this.f1 = 0;
    this.f2 = 0;
    /** @type {typeof VOWELS[number] | undefined} */
    this.held = undefined;
    /** @type {Record<string, number>} */
    this.w = { a: 0, i: 0, u: 0, e: 0, o: 0 };
  }

  /** Applied when the audio clock reaches the line. @param {string} text */
  setLine(text) {
    const kana = text
      .normalize('NFKC')
      .replace(/[\sー~〜。、!?.…「」『』]/gu, '')
      .replace(/[っッ]$/u, '');
    this.held = VOWELS[KANA.findIndex((pattern) => pattern.test(kana))];
  }

  /**
   * One frame: [samples] is a window (about 2048 samples) around what is heard now.
   * @param {Float32Array} samples
   * @param {number} dt seconds since the last frame
   * @returns {Speech}
   */
  analyze(samples, dt) {
    let sum = 0;
    let crossings = 0;
    for (let i = 0; i < samples.length; i++) {
      sum += samples[i] * samples[i];
      if (i && samples[i] >= 0 !== samples[i - 1] >= 0) crossings++;
    }
    const rms = Math.sqrt(sum / Math.max(1, samples.length));
    const zcr = (crossings * this.rate) / (2 * Math.max(1, samples.length));
    const level = Math.min(1, Math.max(0, (rms - GATE) / (GATE * 8)));
    this.vol += (level - this.vol) * (1 - Math.exp(-dt / (level > this.vol ? 0.03 : 0.075)));

    let f1 = 0;
    let f2 = 0;
    // High crossing rates make LPC unreliable, but don't invalidate an
    // explicit timed vowel. Both paths still release when the audio fades.
    const audible = level > 0.03;
    if (audible && zcr < 3000 && !this.held) [f1, f2] = this.formantPair(samples);
    const k = 1 - Math.exp(-dt / 0.06);
    if (audible && this.held) {
      for (const v of VOWELS) this.w[v] += (Number(v === this.held) - this.w[v]) * k;
    } else if (f1 > 0 && f2 > 0) {
      this.f1 += (f1 - this.f1) * (this.f1 ? 0.5 : 1);
      this.f2 += (f2 - this.f2) * (this.f2 ? 0.5 : 1);
      /** @type {Record<string, number>} */
      const ws = {};
      let total = 0;
      for (const v of VOWELS) {
        const da = Math.log(this.f1 / (BASE_FORMANTS[v][0] * FORMANT_SCALE));
        const db = Math.log(this.f2 / (BASE_FORMANTS[v][1] * FORMANT_SCALE));
        ws[v] = Math.exp(-(da * da + db * db) / (2 * 0.22 * 0.22)) + 1e-6;
        total += ws[v];
      }
      for (const v of VOWELS) this.w[v] += (ws[v] / total - this.w[v]) * k;
    } else {
      for (const v of VOWELS) this.w[v] += (0 - this.w[v]) * k;
    }

    this.open += (this.vol - this.open) * (1 - Math.exp(-dt / 0.043));
    const open = this.open < 1e-3 ? 0 : this.open;
    // The fitted lip fades with vowel weight and closes with the shared opening.
    const voiced = Math.min(1, open / 0.05);
    /** @type {Record<string, number>} */
    const vowels = {};
    for (const v of VOWELS) vowels['Param' + v.toUpperCase()] = this.w[v] * voiced;
    vowels.ParamRoundU = vowels.ParamU;
    vowels.ParamRoundO = vowels.ParamO;
    return { open, vowels };
  }

  /** @param {Float32Array} samples @returns {[number, number]} */
  formantPair(samples) {
    const dec = this.decimate;
    const n = Math.floor(samples.length / dec);
    const x = new Float64Array(n);
    let prev = 0;
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let j = 0; j < dec; j++) s += samples[i * dec + j];
      s /= dec;
      x[i] = (s - 0.97 * prev) * (0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (n - 1)));
      prev = s;
    }
    const a = lpc(x, this.order);
    if (!a) return [0, 0];
    const peaks = formants(a, this.fs);
    const c1 = peaks.find((q) => q[0] >= 220 && q[0] <= 1200);
    if (!c1) return [0, 0];
    /** @type {[number, number] | null} */
    let best = null;
    for (const q of peaks) {
      if (q[0] >= Math.max(c1[0] + 250, 650) && q[0] <= 3000 && (!best || q[1] > best[1])) best = q;
    }
    // High I can put the second resonance above 3 kHz. A weaker
    // second harmonic near 2*F1 would otherwise look like O. Only
    // reconsider that harmonic when a distinct upper peak is present.
    if (best && c1[0] <= 450 && Math.abs(best[0] - 2 * c1[0]) <= 75 && best[1] < c1[1] * 0.25) {
      const upper = peaks.find(([f, p]) => f > 3000 && p >= best[1] * 0.08);
      if (upper) return [c1[0], upper[0]];
    }
    return [c1[0], best ? best[0] : 0];
  }
}

/**
 * Little-endian signed 16-bit PCM to floats. A chunk can split a sample; the odd byte comes back
 * as [rest] to prepend to the next chunk.
 * @param {Uint8Array} bytes @param {Uint8Array} [carry]
 */
export function pcm16ToFloat(bytes, carry = new Uint8Array(0)) {
  const all = carry.length ? new Uint8Array([...carry, ...bytes]) : bytes;
  const count = Math.floor(all.length / 2);
  const view = new DataView(all.buffer, all.byteOffset, count * 2);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
  return { samples, rest: all.slice(count * 2) };
}

/**
 * Where each scheduled piece of a stream plays: segments of [time, first sample, length], so
 * "which sample is heard now" and "when is sample n heard" both have exact answers.
 */
export class StreamClock {
  /** @param {number} rate @param {number} lead seconds of buffer before the first sample */
  constructor(rate, lead) {
    this.rate = rate;
    this.lead = lead;
    this.total = 0;
    this.end = 0;
    /** @type {{ time: number, sample: number, length: number }[]} */
    this.segments = [];
  }

  /**
   * Places [length] more samples right after the last ones, or [lead] after [now] when playback
   * already ran dry. Returns the start time to schedule them at.
   * @param {number} length @param {number} now
   */
  schedule(length, now) {
    const time = this.end > now ? this.end : now + this.lead;
    this.segments.push({ time, sample: this.total, length });
    this.total += length;
    this.end = time + length / this.rate;
    return time;
  }

  /** The stream sample heard at [time], or -1 outside every segment. @param {number} time */
  sampleAt(time) {
    for (const s of this.segments) {
      const offset = Math.floor((time - s.time) * this.rate + 1e-6);
      if (offset >= 0 && offset < s.length) return s.sample + offset;
    }
    return -1;
  }

  /** How many samples have been heard by [time], gaps skipped. @param {number} time */
  position(time) {
    let heard = 0;
    for (const s of this.segments)
      heard += Math.min(s.length, Math.max(0, Math.floor((time - s.time) * this.rate + 1e-6)));
    return heard;
  }

  /** When stream sample [n] is heard, or null when it has not been scheduled. @param {number} n */
  timeOf(n) {
    const s = this.segments.find((seg) => n >= seg.sample && n < seg.sample + seg.length);
    return s ? s.time + (n - s.sample) / this.rate : null;
  }
}
