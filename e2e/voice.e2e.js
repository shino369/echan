// The tray's voice model and voice pickers, and the daemon starting a stopped engine, against a
// stub speech.cpp in a fixture voice folder (ECHAN_VOICE_DIR), so nothing real is touched.
import { execFile, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { request } from '../src/shared/client.js';
import { launch } from './helpers.js';

test.describe.configure({ mode: 'serial' });
test.skip(process.platform === 'win32', 'the stub speech.cpp is a shell script');

/** speech models --json: v5 fetched, MF only as q8_0, v4.1 RF not at all. */
const CATALOG = {
  models: [
    { name: 'irodori-tts-v5', type: 'f16', files: [{ type: 'f16', fetched: true }] },
    {
      name: 'irodori-tts-mf',
      type: 'f16',
      files: [
        { type: 'f16', fetched: false },
        { type: 'q8_0', fetched: true },
      ],
    },
    { name: 'irodori-tts', type: 'f16', files: [{ type: 'f16', fetched: false }] },
  ],
};

/** @type {Awaited<ReturnType<typeof launch>>} */
let ctx;
let voiceDir = '';
let port = 0;
let served = '';
/** @type {http.Server | undefined} */
let engine;
/** @type {string[]} */
const asked = [];

/** The start of a speech.cpp voice file: GGUF v3 with general.architecture = [arch]. */
function voiceHeader(/** @type {string} */ arch) {
  const str = (/** @type {string} */ t) => {
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(Buffer.byteLength(t)));
    return Buffer.concat([len, Buffer.from(t)]);
  };
  const head = Buffer.alloc(24);
  head.write('GGUF', 0);
  head.writeUInt32LE(3, 4);
  head.writeBigUInt64LE(1n, 16);
  const type = Buffer.alloc(4);
  type.writeUInt32LE(8);
  return Buffer.concat([head, str('general.architecture'), type, str(arch)]);
}

/** A free loopback port (listen on 0, then let it go). */
async function freePort() {
  const server = http.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  await new Promise((r) => server.close(() => r(undefined)));
  return port;
}

/** A fake engine on the fixture port: answers the health check and speaks a short silence. */
function startFakeEngine() {
  engine = http.createServer(async (req, res) => {
    let text = '';
    for await (const part of req) text += part;
    if (req.url === '/v1/models') return res.end('{"data":[]}');
    asked.push(JSON.parse(text).input);
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-sample-rate': '24000' });
    res.end(Buffer.alloc(24000));
  });
  return new Promise((r) => engine?.listen(port, '127.0.0.1', () => r(undefined)));
}

const config = () => JSON.parse(readFileSync(path.join(ctx.home, 'config.json'), 'utf8'));

/**
 * The tray template as [label, [item, checked][]] for the voice items. Drama is a file preset, so
 * it shows when this machine has its weights; the fixture catalog decides the rest.
 * @returns {Promise<[string, [string, boolean][]][]>}
 */
const voiceItems = async () =>
  (await trayItems()).map(([label, items]) => [label, items.filter(([n]) => n !== 'drama-3-ja')]);

/** @returns {Promise<[string, [string, boolean][]][]>} */
const trayItems = () =>
  ctx.app.evaluate(() =>
    /** @type {any} */ (globalThis)
      .__echanTray()
      .filter((/** @type {any} */ i) => i.submenu && /^(Voice model|Speaking voice)$/.test(i.label))
      .map((/** @type {any} */ i) => [
        i.label,
        i.submenu.map((/** @type {any} */ s) => [s.label, s.checked]),
      ])
  );

test.beforeAll(async () => {
  port = await freePort();
  ctx = await launch({ ECHAN_VOICE_DIR: '' });
  await ctx.app.close();
  voiceDir = path.join(ctx.home, 'voice');
  served = path.join(ctx.home, 'served');
  mkdirSync(path.join(voiceDir, 'voices'), { recursive: true });
  for (const f of ['echan-irodori.voice.gguf', 'echan-calm-irodori.voice.gguf'])
    writeFileSync(path.join(voiceDir, 'voices', f), '');
  // Own voices: one made for Irodori (listed), one for Drama (another codec: not listed).
  writeFileSync(path.join(voiceDir, 'voices', 'mine.voice.gguf'), voiceHeader('irodori-tts-voice'));
  writeFileSync(path.join(voiceDir, 'voices', 'old.voice.gguf'), voiceHeader('drama3-voice'));
  const speech = path.join(voiceDir, 'speech');
  writeFileSync(
    speech,
    [
      '#!/bin/sh',
      `if [ "$1" = models ]; then echo '${JSON.stringify(CATALOG)}'; exit 0; fi`,
      'if [ "$1" = --version ]; then echo "speech.cpp 0.15.0, C API 4.6"; exit 0; fi',
      'if [ "$1" = voice ] && [ "${3##*/}" = fail.wav ]; then for out do :; done; echo partial > "$out"; exit 2; fi',
      'if [ "$1" = voice ]; then for out do :; done; cat "$3" > "$out"; exit $?; fi',
      `echo "$@" > '${served}'`,
      '',
    ].join('\n')
  );
  chmodSync(speech, 0o755);
  writeFileSync(
    path.join(ctx.home, 'config.json'),
    JSON.stringify({
      tts: {
        model: 'irodori-tts-v5',
        irodori: { steps: 40 },
        voice: 'echan',
        speech,
        port,
        style: null,
        asr: null,
        verifyTakes: false,
        leadMs: 0,
        gapMs: 0,
      },
    })
  );
  ctx = await launch({ ECHAN_HOME: ctx.home, ECHAN_VOICE_DIR: voiceDir });
});

test.afterAll(async () => {
  await request({
    socketPath: ctx.daemonSock,
    token: ctx.token,
    method: 'POST',
    path: '/v1/exit',
    json: {},
  }).catch(() => {});
  await new Promise((r) => (engine ? engine.close(() => r(undefined)) : r(undefined)));
  await ctx?.app.close();
});

test('the tray lists only downloaded models and this codec’s voices, and switches', async () => {
  await expect.poll(voiceItems, { timeout: 10_000 }).toEqual([
    [
      'Voice model',
      [
        ['irodori-tts-v5', true],
        ['irodori-tts-v5-16', false],
      ],
    ],
    [
      'Speaking voice',
      [
        ['echan', true],
        ['echan-calm', false],
        ['mine', false],
      ],
    ],
  ]);
  for (const [menu, item] of [
    ['Voice model', 'irodori-tts-v5-16'],
    ['Speaking voice', 'echan-calm'],
    ['Speaking voice', 'mine'],
  ]) {
    await ctx.app.evaluate(
      (_e, [menu, item]) =>
        /** @type {any} */ (globalThis)
          .__echanTray()
          .find((/** @type {any} */ i) => i.label === menu)
          .submenu.find((/** @type {any} */ s) => s.label === item)
          .click(),
      [menu, item]
    );
    await expect
      .poll(async () => (await voiceItems()).find(([label]) => label === menu)?.[1], {
        timeout: 10_000,
      })
      .toContainEqual([item, true]);
  }
  expect(config().tts).toMatchObject({
    voice: 'mine',
    voiceFile: 'voices/mine.voice.gguf',
    irodori: { steps: 16 },
  });
  expect(existsSync(served)).toBe(false); // the engine was down: switching did not start it
});

test('with voice on and the engine stopped, the daemon starts it, then speaks', async () => {
  writeFileSync(
    path.join(ctx.home, 'config.json'),
    JSON.stringify({ ...config(), voice: true, avatar: true })
  );
  const hook = spawn(process.execPath, ['hooks/echan/hook.js', '--harness', 'claude'], {
    env: { ...process.env, ECHAN_HOME: ctx.home, ECHAN_VOICE_DIR: voiceDir },
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  hook.stdin.end(
    JSON.stringify({
      hook_event_name: 'Stop',
      session_id: 'engine',
      last_assistant_message: 'おまたせ、おじさん。',
    })
  );
  // voice.js on ran the stub as `speech serve <model> … --port <port>`; play the engine it would be.
  await expect.poll(() => existsSync(served), { timeout: 10_000 }).toBe(true);
  expect(readFileSync(served, 'utf8')).toMatch(
    new RegExp(`^serve irodori-tts-v5 .*--port ${port}`)
  );
  await startFakeEngine();
  await expect.poll(() => asked, { timeout: 15_000 }).toEqual(['おまたせ、おじさん。']);
  await request({ socketPath: ctx.sock, token: ctx.token, path: '/v1/state' });
});

test('refuses PDD on an older speech engine and preserves the running model', async () => {
  const before = config().tts;
  for (const args of [
    ['model', 'irodori-tts-v5-pdd4'],
    ['on', '--model', 'irodori-tts-v5-pdd4'],
  ]) {
    await expect(
      promisify(execFile)(process.execPath, ['cli/echan.js', 'voice', ...args], {
        env: { ...process.env, ECHAN_HOME: ctx.home, ECHAN_VOICE_DIR: voiceDir },
        timeout: 3_000,
      })
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/Fix:.*speech update/) });
    expect(config().tts).toEqual(before);
    expect((await fetch(`http://127.0.0.1:${port}/v1/models`)).ok).toBe(true);
  }
});

test('restores the model settings when reloading throws before the engine stops', async () => {
  if (!engine) await startFakeEngine();
  const before = config().tts;
  const blockedVoiceDir = path.join(ctx.home, 'blocked-voice');
  mkdirSync(path.join(blockedVoiceDir, 'state', 'generation'), { recursive: true });
  // The test process hosts the fake engine. Reach the blocked generation write before any stop.
  writeFileSync(
    path.join(blockedVoiceDir, 'state', 'server.pid'),
    JSON.stringify({ pid: process.pid })
  );
  await expect(
    promisify(execFile)(
      process.execPath,
      ['cli/echan.js', 'voice', 'model', 'irodori-tts-mf:q8_0'],
      {
        env: { ...process.env, ECHAN_HOME: ctx.home, ECHAN_VOICE_DIR: blockedVoiceDir },
        timeout: 3000,
      }
    )
  ).rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/generation/) });
  expect(config().tts).toEqual(before);
  expect((await fetch(`http://127.0.0.1:${port}/v1/models`)).ok).toBe(true);
});

test('preserves both Japanese-named imports and refuses a second write to the same name', async () => {
  const run = (/** @type {string} */ sample) =>
    promisify(execFile)(process.execPath, ['cli/echan.js', 'voice', 'import', '--', sample], {
      env: { ...process.env, ECHAN_HOME: ctx.home, ECHAN_VOICE_DIR: voiceDir },
    });
  const first = path.join(ctx.home, '音声一.wav');
  const second = path.join(ctx.home, '音声二.wav');
  const library = path.join(ctx.home, 'models', 'voices');
  writeFileSync(first, 'first');
  writeFileSync(second, 'second');
  await run(first);
  await run(second);
  expect(readFileSync(path.join(library, '音声一.voice.gguf'), 'utf8')).toBe('first');
  expect(readFileSync(path.join(library, '音声二.voice.gguf'), 'utf8')).toBe('second');

  writeFileSync(first, 'new contents');
  await expect(run(first)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringMatching(/already exists/),
  });
  expect(readFileSync(path.join(library, '音声一.voice.gguf'), 'utf8')).toBe('first');
});

test('preserves an explicit output when the voice encoder fails after writing', async () => {
  const sample = path.join(ctx.home, 'fail.wav');
  const target = path.join(ctx.home, 'explicit.voice.gguf');
  writeFileSync(sample, 'recording');
  writeFileSync(target, 'previous voice');
  await expect(
    promisify(execFile)(
      process.execPath,
      ['cli/echan.js', 'voice', 'import', '--out', target, '--', sample],
      { env: { ...process.env, ECHAN_HOME: ctx.home, ECHAN_VOICE_DIR: voiceDir } }
    )
  ).rejects.toMatchObject({ code: 2 });
  expect(readFileSync(target, 'utf8')).toBe('previous voice');
});

test('restores an explicit voice and its settings after failed activation', async () => {
  await new Promise((resolve) => engine?.close(() => resolve(undefined)));
  engine = undefined;
  const speech = path.join(voiceDir, 'speech-import');
  const target = path.join(ctx.home, 'previous.voice.gguf');
  const sample = path.join(ctx.home, 'recording.wav');
  writeFileSync(sample, 'source');
  writeFileSync(target, 'previous voice');
  writeFileSync(
    speech,
    [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const args = process.argv.slice(2);',
      'if (args[0] === "voice") { fs.writeFileSync(args.at(-1), "invalid replacement"); process.exit(0); }',
      'const nameAndFile = args[args.indexOf("--add-voice") + 1];',
      'if (fs.readFileSync(nameAndFile.split("=")[1], "utf8") !== "previous voice") process.exit(2);',
      'require("node:http").createServer((_req, res) => res.end("{}")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1");',
    ].join('\n')
  );
  chmodSync(speech, 0o755);
  const previous = { ...config().tts, speech, voiceFile: target };
  writeFileSync(path.join(ctx.home, 'config.json'), JSON.stringify({ ...config(), tts: previous }));
  const run = (/** @type {string[]} */ args) =>
    promisify(execFile)(process.execPath, ['cli/echan.js', 'voice', ...args], {
      env: { ...process.env, ECHAN_HOME: ctx.home, ECHAN_VOICE_DIR: voiceDir },
    });
  try {
    await run(['on']);
    await expect(
      run(['import', '--name', 'replacement', '--out', target, '--use', '--', sample])
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/engine exited/) });
    expect(readFileSync(target, 'utf8')).toBe('previous voice');
    expect(config().tts).toEqual(previous);
    expect((await fetch(`http://127.0.0.1:${port}/v1/models`)).ok).toBe(true);
  } finally {
    await run(['off']);
  }
});
