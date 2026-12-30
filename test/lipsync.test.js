import { describe, expect, it } from 'vitest';
import {
  BASE_FORMANTS,
  FORMANT_SCALE,
  LipSync,
  StreamClock,
  pcm16ToFloat,
} from '../src/shared/lipsync.js';

const RATE = 44100;

/**
 * A glottal pulse train at [pitch] Hz through two resonators at [f1] and [f2]: enough of a vowel
 * for LPC to find its formants.
 * @param {number} f1 @param {number} f2 @param {number} seconds @param {number} [gain]
 */
function vowel(f1, f2, seconds, gain = 0.3, pitch = 220) {
  const n = Math.round(RATE * seconds);
  const out = new Float32Array(n);
  /** @param {Float32Array} x @param {number} f @param {number} bw */
  const resonate = (x, f, bw) => {
    const r = Math.exp((-Math.PI * bw) / RATE);
    const a1 = 2 * r * Math.cos((2 * Math.PI * f) / RATE);
    const a2 = -r * r;
    const y = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) y[i] = x[i] + a1 * (y[i - 1] ?? 0) + a2 * (y[i - 2] ?? 0);
    return y;
  };
  const pulses = new Float32Array(n);
  const period = Math.round(RATE / pitch);
  for (let i = 0; i < n; i += period) pulses[i] = 1;
  const y = resonate(resonate(pulses, f1, 90), f2, 110);
  let peak = 0;
  for (const v of y) peak = Math.max(peak, Math.abs(v));
  for (let i = 0; i < n; i++) out[i] = (y[i] / peak) * gain;
  return out;
}

/** Feeds [signal] in 1/60 s frames with a 2048-sample window and returns the last result. */
function run(/** @type {LipSync} */ lip, /** @type {Float32Array} */ signal) {
  const hop = Math.round(RATE / 60);
  let result = lip.analyze(signal.subarray(0, 2048), 1 / 60);
  for (let at = hop; at + 2048 <= signal.length; at += hop)
    result = lip.analyze(signal.subarray(at, at + 2048), 1 / 60);
  return result;
}

describe('LipSync', () => {
  it('distinguishes a high I resonance from the second harmonic of a bright voice', () => {
    // A strong 425 Hz fundamental, its second harmonic, and a much higher
    // resonance near 3.4 kHz, as in sustained Japanese I from the calm voice.
    const samples = Float32Array.from({ length: RATE }, (_, i) => {
      const phase = (2 * Math.PI * 425 * i) / RATE;
      return (
        0.25 *
        (Math.sin(phase) +
          0.16 * Math.sin(phase * 2) +
          0.1 * Math.sin(phase * 8) +
          0.07 * Math.sin(phase * 9))
      );
    });
    const { vowels } = run(new LipSync(RATE), samples);
    expect(vowels.ParamI).toBeGreaterThan(vowels.ParamO);
    expect(vowels.ParamI).toBeGreaterThan(vowels.ParamE);
  });

  it('retains O when the second harmonic dominates the higher resonance', () => {
    const samples = Float32Array.from({ length: RATE }, (_, i) => {
      const phase = (2 * Math.PI * 425 * i) / RATE;
      return 0.15 * (Math.sin(phase) + 1.5 * Math.sin(phase * 2) + 0.05 * Math.sin(phase * 8));
    });
    const { vowels } = run(new LipSync(RATE), samples);
    expect(vowels.ParamO).toBeGreaterThan(0.7);
  });

  it('only uses a single unambiguous vowel for a spoken line, with the original volume gate', () => {
    const lip = new LipSync(RATE);
    const tone = vowel(900, 1440, 0.7);
    for (const [line, id] of [
      ['「あー！」', 'A'],
      ['いーーーーっ！', 'I'],
      ['ウウー', 'U'],
      ['『いー！』', 'I'],
      ['えぇ…', 'E'],
      ['お～', 'O'],
    ]) {
      lip.setLine(line);
      const heard = run(lip, tone);
      expect(heard.vowels['Param' + id]).toBeGreaterThan(0.9);
      expect(heard.open).toBeGreaterThan(0.5);
      expect(heard.vowels.ParamRoundU).toBe(heard.vowels.ParamU);
      expect(heard.vowels.ParamRoundO).toBe(heard.vowels.ParamO);
    }
    const silence = run(lip, new Float32Array(RATE));
    expect(silence.open).toBe(0);
    expect(silence.vowels.ParamO).toBe(0);
    for (const line of ['いーね', 'イエ', 'いー、おー', 'いっしょ', '', 'I']) {
      lip.setLine('いー');
      lip.setLine(line);
      expect(run(lip, tone).vowels.ParamA).toBeGreaterThan(0.7);
    }
  });

  it('keeps a known sustained U when high frequencies obscure the formants', () => {
    const lip = new LipSync(RATE);
    lip.setLine('うーーーー！');
    const noisy = Float32Array.from(
      { length: RATE / 2 },
      (_, i) => 0.16 * Math.sin((2 * Math.PI * 4150 * i) / RATE)
    );
    expect(run(lip, noisy).vowels.ParamU).toBeGreaterThan(0.9);
    expect(run(lip, new Float32Array(RATE)).vowels.ParamU).toBe(0);
  });

  it('keeps the mouth closed on silence', () => {
    const result = run(new LipSync(RATE), new Float32Array(RATE));
    expect(result.open).toBe(0);
    expect(result.vowels.ParamA).toBe(0);
  });

  it('opens the mouth for voiced sound', () => {
    const [f1, f2] = BASE_FORMANTS.a.map((f) => f * FORMANT_SCALE);
    expect(run(new LipSync(RATE), vowel(f1, f2, 0.6)).open).toBeGreaterThan(0.6);
  });

  for (const v of /** @type {const} */ (['a', 'i', 'u', 'e', 'o'])) {
    it(`hears the vowel ${v}`, () => {
      const [f1, f2] = BASE_FORMANTS[v].map((f) => f * FORMANT_SCALE);
      const result = run(new LipSync(RATE), vowel(f1, f2, 0.8));
      const top = Object.entries(result.vowels)
        .filter(([id]) => /^Param[AIUEO]$/.test(id))
        .sort((x, y) => y[1] - x[1])[0][0];
      expect(top).toBe('Param' + v.toUpperCase());
    });
  }

  it('rounds the lips for u and o and closes again after speech', () => {
    const [f1, f2] = BASE_FORMANTS.o.map((f) => f * FORMANT_SCALE);
    const lip = new LipSync(RATE);
    const voiced = run(lip, vowel(f1, f2, 0.8));
    expect(voiced.vowels.ParamRoundO).toBeCloseTo(voiced.vowels.ParamO);
    const after = run(lip, new Float32Array(RATE / 2));
    expect(after.open).toBeLessThan(0.05);
    expect(after.vowels.ParamO).toBeLessThan(0.05);
  });

  it('ignores high-frequency hiss', () => {
    const noise = new Float32Array(RATE);
    for (let i = 0; i < noise.length; i++)
      noise[i] = (i % 2 ? 0.2 : -0.2) * (0.5 + 0.5 * Math.sin(i));
    const result = run(new LipSync(RATE), noise);
    expect(result.vowels.ParamA + result.vowels.ParamI + result.vowels.ParamU).toBeLessThan(0.2);
  });
});

describe('pcm16ToFloat', () => {
  it('converts little-endian 16-bit samples, keeping an odd trailing byte for later', () => {
    const bytes = new Uint8Array([0x00, 0x80, 0xff, 0x7f, 0x00, 0x00, 0x12]);
    const { samples, rest } = pcm16ToFloat(bytes);
    expect([...samples]).toEqual([-1, 32767 / 32768, 0]);
    expect([...rest]).toEqual([0x12]);
    const joined = pcm16ToFloat(new Uint8Array([0x00]), rest);
    expect(joined.samples).toHaveLength(1);
    expect(joined.rest).toHaveLength(0);
  });
});

describe('StreamClock', () => {
  it('schedules segments back to back after a lead and maps time to samples', () => {
    const clock = new StreamClock(1000, 0.1);
    expect(clock.schedule(500, 2)).toBe(2.1);
    expect(clock.schedule(500, 2.2)).toBe(2.6);
    expect(clock.sampleAt(2.05)).toBe(-1);
    expect(clock.sampleAt(2.1)).toBe(0);
    expect(clock.sampleAt(2.35)).toBe(250);
    expect(clock.sampleAt(2.85)).toBe(750);
    expect(clock.sampleAt(3.2)).toBe(-1);
    expect(clock.timeOf(750)).toBeCloseTo(2.85);
    expect(clock.timeOf(5000)).toBeNull();
    expect(clock.end).toBeCloseTo(3.1);
  });

  it('restarts after an underrun without overlapping', () => {
    const clock = new StreamClock(1000, 0.1);
    clock.schedule(100, 0);
    expect(clock.schedule(100, 5)).toBe(5.1);
    expect(clock.sampleAt(5.15)).toBe(150);
    expect(clock.timeOf(50)).toBeCloseTo(0.15);
    expect(clock.total).toBe(200);
  });
});
