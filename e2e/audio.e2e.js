import path from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, test } from '@playwright/test';
import { request } from '../src/shared/client.js';
import { importModel } from '../src/tools/import-model.js';
import { writeMinimalPackage } from '../test/cubism-fixtures.js';
import { launch } from './helpers.js';

test.describe.configure({ mode: 'serial' });

/** @type {Awaited<ReturnType<typeof launch>>} */
let ctx;

test.beforeAll(async () => {
  ctx = await launch();
  // Lip sync runs while muted; the suite stays quiet.
  await request({
    socketPath: ctx.sock,
    token: ctx.token,
    method: 'POST',
    path: '/v1/command',
    json: { op: 'ui', mute: true },
  });
});
test.afterAll(async () => ctx?.app.close());

const RATE = 44100;

/** A vowel (220 Hz pulses through two resonators, default "a") as s16le.
 * @param {number} seconds @param {number} [f1] @param {number} [f2] */
function vowelPcm(seconds, f1 = 900, f2 = 1440) {
  const n = Math.round(RATE * seconds);
  const y = new Float64Array(n);
  /** @param {Float64Array} x @param {number} f @param {number} bw */
  const resonate = (x, f, bw) => {
    const r = Math.exp((-Math.PI * bw) / RATE);
    const a1 = 2 * r * Math.cos((2 * Math.PI * f) / RATE);
    const out = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++)
      out[i] = x[i] + a1 * (out[i - 1] ?? 0) - r * r * (out[i - 2] ?? 0);
    return out;
  };
  for (let i = 0; i < n; i += Math.round(RATE / 220)) y[i] = 1;
  const v = resonate(resonate(y, f1, 90), f2, 110);
  let peak = 0;
  for (const s of v) peak = Math.max(peak, Math.abs(s));
  const pcm = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round((v[i] / peak) * 0.3 * 32767), i * 2);
  return pcm;
}

/**
 * Streams [pcm] to /v1/audio in real time, as the daemon's app sink does. `kill` aborts the
 * request (the daemon cancelling a reply).
 * @param {Buffer} pcm @param {string} [generation]
 */
function playPcm(pcm, generation = '') {
  const stream = new PassThrough();
  const abort = new AbortController();
  const query = new URLSearchParams({ rate: String(RATE) });
  if (generation) query.set('generation', generation);
  const step = Math.round(RATE / 50) * 2;
  let at = 0;
  const timer = setInterval(() => {
    if (at >= pcm.length) {
      clearInterval(timer);
      stream.end();
      return;
    }
    stream.write(pcm.subarray(at, at + step));
    at += step;
  }, 20);
  const exited = request({
    socketPath: ctx.sock,
    token: ctx.token,
    method: 'POST',
    path: `/v1/audio?${query}`,
    stream,
    signal: abort.signal,
  }).then(
    (res) => ({ status: res.status }),
    (error) => ({ status: 0, error: /** @type {Error} */ (error).name })
  );
  exited.finally(() => clearInterval(timer));
  return {
    kill: () => {
      clearInterval(timer);
      abort.abort();
    },
    exited: /** @type {Promise<{ status: number, error?: string }>} */ (exited),
  };
}

const state = async () =>
  (await request({ socketPath: ctx.sock, token: ctx.token, path: '/v1/state' })).json;

/** @param {string} name */
const switchModel = (name) =>
  request({
    socketPath: ctx.sock,
    token: ctx.token,
    method: 'POST',
    path: '/v1/model',
    json: { name },
  });

/** @param {string} name @param {string} [mouthId] */
async function addCubism(name, mouthId) {
  const pkg = writeMinimalPackage(path.join(ctx.home, name), mouthId);
  await importModel({
    modelPath: pkg.model3Path,
    outDir: path.join(ctx.home, 'models', 'avatars', name),
  });
}

test('uses a held kana only for the matching samples of the spoken line', async () => {
  // This ambiguous O-like signal is intentionally the same throughout.
  const generation = 'kana';
  for (const [offset, text] of [
    [0, 'ふつう'],
    [RATE, '[優しく]いーーーーっ！'],
    [RATE * 2, 'おはよう'],
    [RATE * 3, 'いー'],
  ]) {
    await request({
      socketPath: ctx.sock,
      token: ctx.token,
      method: 'POST',
      path: '/v1/chunk',
      json: { generation, offset, text },
    });
  }
  const { exited } = playPcm(vowelPcm(5, 550, 980), generation);
  const sequence = /** @type {string[]} */ ([]);
  let sentLate = false;
  let ended = false;
  void exited.then(() => {
    ended = true;
  });
  while (!ended) {
    const { values, speaking } = await state();
    if (speaking) {
      const vowel =
        values.ParamI > 0.8 && values.ParamMouthOpenY < 0.35
          ? 'I'
          : values.ParamO > 0.65
            ? 'O'
            : '';
      if (vowel && sequence.at(-1) !== vowel) sequence.push(vowel);
      if (!sentLate && sequence.length === 3) {
        const delayed = await request({
          socketPath: ctx.sock,
          token: ctx.token,
          method: 'POST',
          path: '/v1/chunk',
          json: { generation, offset: RATE, text: 'いー' },
        });
        expect(delayed.status).toBe(200);
        // An unscoped line sent during playback is a valid line boundary.
        const next = await request({
          socketPath: ctx.sock,
          token: ctx.token,
          method: 'POST',
          path: '/v1/chunk',
          json: { offset: RATE * 4, text: 'おはよう' },
        });
        expect(next.status).toBe(200);
        sentLate = true;
      }
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  expect(await exited).toEqual({ status: 200 });
  expect(sequence).toEqual(['O', 'I', 'O', 'I', 'O']);
  expect(sentLate).toBe(true);
});

test('keeps the jaw shallow during a sustained voiced i', async () => {
  // At this pitch a 300 Hz resonator puts the measured first formant near
  // 350 Hz, clear of the boundary with E. Sample throughout the voiced segment.
  const { exited } = playPcm(vowelPcm(1.4, 300, 2645));
  let consecutive = 0;
  await expect
    .poll(
      async () => {
        const { values } = await state();
        const shallow =
          values.ParamI > 0.8 && values.ParamMouthOpenY > 0.05 && values.ParamMouthOpenY < 0.35;
        consecutive = shallow ? consecutive + 1 : 0;
        return consecutive;
      },
      { timeout: 2000, intervals: [50] }
    )
    .toBeGreaterThanOrEqual(3);
  expect(await exited).toEqual({ status: 200 });
  await expect.poll(async () => (await state()).speaking).toBe(false);
});

test('lip-syncs streamed speech and closes the mouth after it', async () => {
  const started = Date.now();
  const { exited } = playPcm(vowelPcm(1.5));
  let maxOpen = 0;
  let maxA = 0;
  let speaking = false;
  while (Date.now() - started < 1400) {
    const s = await state();
    speaking ||= s.speaking;
    maxOpen = Math.max(maxOpen, s.values.ParamMouthOpenY);
    maxA = Math.max(maxA, s.values.ParamA);
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(speaking).toBe(true);
  expect(maxOpen).toBeGreaterThan(0.5);
  expect(maxA).toBeGreaterThan(0.3);
  const result = await exited;
  expect(result).toEqual({ status: 200 });
  // The request returns once the last sample was heard.
  expect(Date.now() - started).toBeGreaterThan(1500);
  await expect.poll(async () => (await state()).speaking, { timeout: 1000 }).toBe(false);
  expect((await state()).values.ParamA).toBeLessThan(0.05);
});

test('stops at once when the stream is aborted', async () => {
  const { kill, exited } = playPcm(vowelPcm(5));
  await expect.poll(async () => (await state()).speaking, { timeout: 2000 }).toBe(true);
  const killed = Date.now();
  kill();
  await exited;
  await expect.poll(async () => (await state()).speaking, { timeout: 1000 }).toBe(false);
  expect(Date.now() - killed).toBeLessThan(1000);
});

test('a new stream replaces the one playing', async () => {
  const first = playPcm(vowelPcm(4));
  await expect.poll(async () => (await state()).speaking, { timeout: 2000 }).toBe(true);
  const order = /** @type {string[]} */ ([]);
  const second = playPcm(vowelPcm(0.5));
  await Promise.all([
    first.exited.then((r) => order.push(`first ${r.status}`)),
    second.exited.then((r) => order.push(`second ${r.status}`)),
  ]);
  // The daemon aborts the old stream itself; here the old one just feeds a stream nobody plays.
  expect(order).toEqual(['second 200', 'first 200']);
});

const bubbleText = () => ctx.page.evaluate(() => document.getElementById('bubble')?.textContent);
const bubbleHidden = () =>
  ctx.page.evaluate(() => /** @type {HTMLElement} */ (document.getElementById('bubble')).hidden);

test('shows each chunk line and plays its cue when that sample is heard', async () => {
  const chunk = (/** @type {object} */ json) =>
    request({ socketPath: ctx.sock, token: ctx.token, method: 'POST', path: '/v1/chunk', json });
  // The daemon may announce a line before its audio stream has connected.
  expect(
    (
      await chunk({
        generation: 'g1',
        offset: 0,
        rate: RATE,
        tag: '[優しく]',
        text: '[優しく]おはよ',
      })
    ).status
  ).toBe(200);
  await chunk({ generation: 'g1', offset: RATE, tag: '[からかうように]', text: 'ざぁこ♡' });
  const started = Date.now();
  const { exited } = playPcm(vowelPcm(1.6), 'g1');
  await expect.poll(bubbleText, { timeout: 2000 }).toBe('おはよ');
  expect((await state()).cue).toBe('gentle');
  await expect.poll(bubbleText, { timeout: 2000 }).toBe('ざぁこ♡');
  expect(Date.now() - started).toBeGreaterThan(900);
  expect((await state()).cue).toBe('teasing');
  await exited;
  expect(await bubbleHidden()).toBe(false);
  await expect.poll(bubbleHidden, { timeout: 2500 }).toBe(true);
});

test('refuses a malformed chunk with a fix', async () => {
  const res = await request({
    socketPath: ctx.sock,
    token: ctx.token,
    method: 'POST',
    path: '/v1/chunk',
    json: { offset: -1 },
  });
  expect(res.status).toBe(400);
  expect(res.json.fix).toMatch(/offset/);
});

test('keeps streaming speech when a model switch is requested', async () => {
  await addCubism('after-speech');
  const { exited, kill } = playPcm(vowelPcm(1.5));
  try {
    await expect.poll(async () => (await state()).speaking).toBe(true);
    const busy = await switchModel('after-speech');
    expect(busy.status).toBe(400);
    expect(busy.json.fix).toMatch(/speech/);
    expect(await exited).toEqual({ status: 200 });
    expect((await switchModel('after-speech')).status).toBe(200);
  } finally {
    kill();
  }
});

test('drives an imported Cubism model’s custom LipSync parameter', async () => {
  await addCubism('custom-mouth', 'MouthOpenCustom');
  expect((await switchModel('custom-mouth')).status).toBe(200);
  const { exited, kill } = playPcm(vowelPcm(1.5));
  try {
    await expect.poll(async () => (await state()).values.MouthOpenCustom).toBeGreaterThan(0.5);
    expect(await exited).toEqual({ status: 200 });
  } finally {
    kill();
  }
});
