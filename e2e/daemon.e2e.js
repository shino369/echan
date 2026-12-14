// The whole path an agent's hook takes: hook → daemon → (fake engine) → the app.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { request } from '../src/shared/client.js';
import { daemonSocketPath, socketPath } from '../src/shared/paths.js';
import { launch } from './helpers.js';

test.describe.configure({ mode: 'serial' });

const RATE = 44100;
/** @type {Awaited<ReturnType<typeof launch>>} */
let ctx;
/** @type {http.Server} */
let engine;
/** @type {string[]} */
const asked = [];
let sock = '';
let voiceDir = '';

/** A buzzy 1.5 s tone: loud enough to open her mouth. */
function tone() {
  const n = Math.round(RATE * 1.5);
  const pcm = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const v =
      Math.sin((2 * Math.PI * 220 * i) / RATE) + 0.5 * Math.sin((2 * Math.PI * 900 * i) / RATE);
    pcm.writeInt16LE(Math.round(v * 0.25 * 32767), i * 2);
  }
  return pcm;
}

test.beforeAll(async () => {
  ctx = await launch();
  sock = socketPath({ env: { ECHAN_HOME: ctx.home } });
  await request({
    socketPath: sock,
    method: 'POST',
    path: '/v1/command',
    json: { op: 'ui', mute: true },
  });
  engine = http.createServer(async (req, res) => {
    let text = '';
    for await (const part of req) text += part;
    if (req.url === '/v1/models') return res.end('{"data":[]}');
    asked.push(JSON.parse(text).input);
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'x-sample-rate': String(RATE),
    });
    res.end(tone());
  });
  await new Promise((r) => engine.listen(0, '127.0.0.1', () => r(undefined)));
  const port = /** @type {import('node:net').AddressInfo} */ (engine.address()).port;
  voiceDir = path.join(ctx.home, 'voice');
  mkdirSync(voiceDir, { recursive: true });
  writeFileSync(
    path.join(voiceDir, 'config.json'),
    JSON.stringify({ port, style: null, asr: null, verifyTakes: false, leadMs: 0, gapMs: 0 })
  );
});

test.afterAll(async () => {
  await request({
    socketPath: daemonSocketPath({ env: { ECHAN_HOME: ctx.home } }),
    method: 'POST',
    path: '/v1/exit',
    json: {},
  }).catch(() => {});
  await new Promise((r) => engine?.close(() => r(undefined)));
  await ctx?.app.close();
});

/** @param {{ voice: boolean, avatar: boolean }} switches */
const setSwitches = (switches) =>
  writeFileSync(path.join(ctx.home, 'config.json'), JSON.stringify(switches));

/** Runs the hook as Claude Code would. @param {unknown} payload */
function hook(payload) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['hooks/echan/hook.js', '--harness', 'claude'], {
      env: {
        ...process.env,
        ECHAN_HOME: ctx.home,
        ECHAN_VOICE_DIR: voiceDir,
        KYOTEN_VOICE_TAGGER: '',
      },
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.on('close', resolve);
    child.stdin.end(JSON.stringify(payload));
  });
}

const state = async () => (await request({ socketPath: sock, path: '/v1/state' })).json;
const bubbleText = () => ctx.page.evaluate(() => document.getElementById('bubble')?.textContent);
const stop = (/** @type {string} */ reply, /** @type {string} */ session) => ({
  hook_event_name: 'Stop',
  session_id: session,
  last_assistant_message: reply,
});

test('avatar only: tool calls move her, and the reply goes to the dialogue box', async () => {
  setSwitches({ voice: false, avatar: true });
  await hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash' });
  await expect.poll(async () => (await state()).cue, { timeout: 5000 }).toBe('focus');
  await hook(stop('できたよ。テストも全部通ったよ。', 'a'));
  await expect.poll(bubbleText, { timeout: 5000 }).toBe('できたよ。');
  await expect.poll(bubbleText, { timeout: 5000 }).toBe('テストも全部通ったよ。');
  expect(asked).toEqual([]);
});

test('voice and avatar: the reply is spoken through her, with its line in the box', async () => {
  setSwitches({ voice: true, avatar: true });
  await hook(stop('おはよう、おじさん。', 'b'));
  await expect.poll(async () => (await state()).speaking, { timeout: 10_000 }).toBe(true);
  expect(asked).toEqual(['おはよう、おじさん。']);
  await expect.poll(bubbleText, { timeout: 3000 }).toBe('おはよう、おじさん。');
  await expect.poll(async () => (await state()).speaking, { timeout: 5000 }).toBe(false);
});

test('quitting from the CLI turns the avatar off and closes the app', async () => {
  const closed = new Promise((r) => ctx.app.process().once('exit', r));
  const child = spawn(process.execPath, ['cli/echan.js', 'avatar', 'off'], {
    env: { ...process.env, ECHAN_HOME: ctx.home },
    stdio: 'ignore',
  });
  await new Promise((r) => child.on('close', r));
  await closed;
  const { loadSwitches } = await import('../src/shared/settings.js');
  expect(loadSwitches(path.join(ctx.home, 'config.json'))).toEqual({ voice: true, avatar: false });
});
