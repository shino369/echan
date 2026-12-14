import { spawn } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { request } from '../src/shared/client.js';
import { socketPath } from '../src/shared/paths.js';
import { launch } from './helpers.js';

test.describe.configure({ mode: 'serial' });

/** @type {Awaited<ReturnType<typeof launch>>} */
let ctx;
/** @type {string} */
let sock;

test.beforeAll(async () => {
  ctx = await launch();
  sock = socketPath({ env: { ECHAN_HOME: ctx.home } });
  // Lip sync runs while muted; the suite stays quiet.
  await request({
    socketPath: sock,
    method: 'POST',
    path: '/v1/command',
    json: { op: 'ui', mute: true },
  });
});
test.afterAll(async () => ctx?.app.close());

const RATE = 44100;

/** An "a"-like vowel (220 Hz pulses through resonators at 900 and 1440 Hz) as s16le. @param {number} seconds */
function vowelPcm(seconds) {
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
  const v = resonate(resonate(y, 900, 90), 1440, 110);
  let peak = 0;
  for (const s of v) peak = Math.max(peak, Math.abs(s));
  const pcm = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round((v[i] / peak) * 0.3 * 32767), i * 2);
  return pcm;
}

/** Runs `echan play-pcm` like kyoten-voice does, feeding [pcm] in real time. @param {Buffer} pcm */
function playPcm(pcm) {
  const child = spawn(process.execPath, ['cli/echan.js', 'play-pcm', '--rate', String(RATE)], {
    env: { ...process.env, ECHAN_HOME: ctx.home },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const step = Math.round(RATE / 50) * 2;
  let at = 0;
  const timer = setInterval(() => {
    if (at >= pcm.length) {
      clearInterval(timer);
      child.stdin.end();
      return;
    }
    child.stdin.write(pcm.subarray(at, at + step));
    at += step;
  }, 20);
  const exited = new Promise((resolve) =>
    child.on('close', (code) => {
      clearInterval(timer);
      resolve({ code, stderr });
    })
  );
  return {
    child,
    exited: /** @type {Promise<{ code: number | null, stderr: string }>} */ (exited),
  };
}

const state = async () => (await request({ socketPath: sock, path: '/v1/state' })).json;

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
  expect(result).toEqual({ code: 0, stderr: '' });
  // The CLI returns once the last sample was heard.
  expect(Date.now() - started).toBeGreaterThan(1500);
  await expect.poll(async () => (await state()).speaking, { timeout: 1000 }).toBe(false);
  expect((await state()).values.ParamA).toBeLessThan(0.05);
});

test('stops at once when the player is killed', async () => {
  const { child, exited } = playPcm(vowelPcm(5));
  await expect.poll(async () => (await state()).speaking, { timeout: 2000 }).toBe(true);
  const killed = Date.now();
  child.kill('SIGTERM');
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
    first.exited.then((r) => order.push(`first ${r.code}`)),
    second.exited.then((r) => order.push(`second ${r.code}`)),
  ]);
  // kyoten-voice kills the old player itself; here the old one just feeds a stream nobody plays.
  expect(order).toEqual(['second 0', 'first 0']);
});
