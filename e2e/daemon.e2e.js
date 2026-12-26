// The whole path an agent's hook takes: hook → daemon → (fake engine) → the app.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import { request } from '../src/shared/client.js';
import { launch } from './helpers.js';

test.describe.configure({ mode: 'serial' });

const RATE = 44100;
/** @type {Awaited<ReturnType<typeof launch>>} */
let ctx;
/** @type {http.Server} */
let engine;
/** @type {string[]} */
const asked = [];
let voiceDir = '';
let port = 0;
let failSynthesis = false;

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
  await request({
    socketPath: ctx.sock,
    token: ctx.token,
    method: 'POST',
    path: '/v1/command',
    json: { op: 'ui', mute: true },
  });
  engine = http.createServer(async (req, res) => {
    let text = '';
    for await (const part of req) text += part;
    if (req.url === '/v1/models') return res.end('{"data":[]}');
    asked.push(JSON.parse(text).input);
    if (failSynthesis) return res.writeHead(503).end('unavailable');
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'x-sample-rate': String(RATE),
    });
    res.end(tone());
  });
  await new Promise((r) => engine.listen(0, '127.0.0.1', () => r(undefined)));
  port = /** @type {import('node:net').AddressInfo} */ (engine.address()).port;
  voiceDir = path.join(ctx.home, 'voice');
  mkdirSync(voiceDir, { recursive: true });
  const fixture = path.join(voiceDir, 'dsh.cjs');
  writeFileSync(
    fixture,
    `
    const input = JSON.parse(require('node:fs').readFileSync(0,'utf8'));
    if (process.argv[3] !== 'fixture-web' || input.main.provider !== 'fixture' ||
        input.main.model !== 'astra' || input.model !== 'luna') process.exit(2);
    console.log(JSON.stringify({output:'まとめたよ。'}));
  `
  );
  writeFileSync(
    path.join(voiceDir, 'dsh'),
    '#!/usr/bin/env node\n' + readFileSync(fixture, 'utf8'),
    { mode: 0o755 }
  );
  writeFileSync(path.join(voiceDir, 'dsh.cmd'), '@node "%~dp0dsh.cjs" %*\r\n');
});

test.afterAll(async () => {
  await request({
    socketPath: ctx.daemonSock,
    token: ctx.token,
    method: 'POST',
    path: '/v1/exit',
    json: {},
  }).catch(() => {});
  await new Promise((r) => engine?.close(() => r(undefined)));
  await ctx?.app.close();
});

/** @param {{ voice: boolean, avatar: boolean, bubble?: boolean, progress?: boolean, control?: boolean }} switches @param {Record<string, unknown>} [tts] */
const setSwitches = (switches, tts = {}) =>
  writeFileSync(
    path.join(ctx.home, 'config.json'),
    JSON.stringify({
      ...switches,
      tts: { port, style: null, asr: null, verifyTakes: false, leadMs: 0, gapMs: 0, ...tts },
    })
  );

/** @param {unknown} payload @param {string} [harness] @param {string} [bin] */
function hook(payload, harness = 'claude', bin = '') {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['hooks/echan/hook.js', '--harness', harness], {
      env: {
        ...process.env,
        // Only the originating hook can see the DSH fixture.
        PATH: [bin, path.dirname(process.execPath)].filter(Boolean).join(path.delimiter),
        ECHAN_HOME: ctx.home,
        ECHAN_VOICE_DIR: voiceDir,
        KYOTEN_VOICE_TAGGER: '',
        KYOTEN_AGENT: '',
        ANTHROPIC_BASE_URL: '',
      },
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.on('close', resolve);
    child.stdin.end(JSON.stringify(payload));
  });
}

/** Drives the native DSH plugin's Cordis context and sends one approval request. */
function dshApproval(/** @type {{toolName: string, agent: {session: {id: string}}}} */ request) {
  const moduleUrl = pathToFileURL(path.resolve('hooks/echan/dsh.js')).href;
  const script = `
    import { pathToFileURL } from 'node:url';
    const { apply } = await import(${JSON.stringify(moduleUrl)});
    const listeners = new Map();
    apply({
      get: () => ({ name: 'web' }),
      on(name, fn, options) {
        listeners.set(name, { fn, options });
      },
    });
    const approval = listeners.get('approval/request');
    if (!approval || approval.options?.prepend !== true) process.exit(3);
    const outcome = await approval.fn(${JSON.stringify(request)}, async () => 'unavailable');
    if (outcome !== 'unavailable') process.exit(4);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, ECHAN_HOME: ctx.home, KYOTEN_VOICE_TAGGER: '' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0
        ? resolve(undefined)
        : reject(new Error(`DSH plugin exited ${code}: ${stderr.trim()}`))
    );
  });
}

const state = async () =>
  (await request({ socketPath: ctx.sock, token: ctx.token, path: '/v1/state' })).json;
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

test('English opt-in sends a redacted English reply to the avatar without a Japanese rewrite', async () => {
  setSwitches({ voice: false, avatar: true }, { english: true, jev: false });
  await hook(stop('Hey, Shino! Let me see. **API_KEY:** hiddenvalue', 'english'));
  await expect.poll(bubbleText, { timeout: 5000 }).toContain('Hey, Shino! Let me see.');
  expect(await bubbleText()).not.toContain('hiddenvalue');
  expect(asked).toEqual([]);
});

test('avatar menu toggles Speech bubble and Progress notes in the single config.json, and post_tool uses bubble when voice is off', async () => {
  await request({
    socketPath: ctx.daemonSock,
    token: ctx.token,
    method: 'POST',
    path: '/v1/stop',
    json: {},
  });
  setSwitches({ voice: false, avatar: true, bubble: true, progress: false });
  const menuFlags = () =>
    ctx.app.evaluate(() =>
      Object.fromEntries(
        /** @type {any} */ (globalThis)
          .__echanTray()
          .filter((/** @type {any} */ i) => /^(Voice|Speech bubble|Progress notes)$/.test(i.label))
          .map((/** @type {any} */ i) => [i.label, i.checked])
      )
    );
  const clickMenu = (/** @type {string} */ label) =>
    ctx.app.evaluate(
      (_e, target) =>
        /** @type {any} */ (globalThis)
          .__echanTray()
          .find((/** @type {any} */ i) => i.label === target)
          .click(),
      label
    );

  await expect.poll(menuFlags, { timeout: 5000 }).toEqual({
    Voice: false,
    'Speech bubble': true,
    'Progress notes': false,
  });

  // Turn Progress notes ON via the avatar menu and verify post_tool renders in the bubble.
  await clickMenu('Progress notes');
  await expect.poll(menuFlags, { timeout: 5000 }).toMatchObject({ 'Progress notes': true });
  expect(JSON.parse(readFileSync(path.join(ctx.home, 'config.json'), 'utf8')).progress).toBe(true);

  const transcript = path.join(ctx.home, 'claude-progress.jsonl');
  writeFileSync(
    transcript,
    `${JSON.stringify({
      type: 'assistant',
      uuid: 'u-prog-1',
      message: {
        id: 'm-prog-1',
        content: [
          { type: 'text', text: 'テストを確認してるよ。' },
          { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
        ],
      },
    })}\n`
  );
  await hook({
    hook_event_name: 'PostToolUse',
    session_id: 'prog-s1',
    transcript_path: transcript,
  });
  await expect.poll(bubbleText, { timeout: 5000 }).toBe('テストを確認してるよ。');
  expect(asked).toEqual([]);

  // Turn Speech bubble OFF via the avatar menu: persists to config.json, updates UI, never state.json.
  await clickMenu('Speech bubble');
  await expect.poll(menuFlags, { timeout: 5000 }).toMatchObject({ 'Speech bubble': false });
  await expect.poll(async () => (await state()).ui.bubble, { timeout: 5000 }).toBe(false);
  expect(JSON.parse(readFileSync(path.join(ctx.home, 'config.json'), 'utf8')).bubble).toBe(false);
  if (existsSync(path.join(ctx.home, 'state.json'))) {
    const savedState = JSON.parse(readFileSync(path.join(ctx.home, 'state.json'), 'utf8'));
    expect(savedState.avatar?.ui?.bubble).toBeUndefined();
  }

  // Re-enable Speech bubble and turn Progress notes back off for subsequent tests.
  await clickMenu('Speech bubble');
  await clickMenu('Progress notes');
  await expect.poll(menuFlags, { timeout: 5000 }).toEqual({
    Voice: false,
    'Speech bubble': true,
    'Progress notes': false,
  });
});

test('voice and avatar: the reply is spoken through her, with its line in the box', async () => {
  setSwitches({ voice: true, avatar: true });
  await hook(stop('おはよう、おじさん。', 'b'));
  await expect.poll(async () => (await state()).speaking, { timeout: 10_000 }).toBe(true);
  expect(asked).toEqual(['おはよう、おじさん。']);
  await expect.poll(bubbleText, { timeout: 3000 }).toBe('おはよう、おじさん。');
  await expect.poll(async () => (await state()).speaking, { timeout: 5000 }).toBe(false);
});

test('DSH sends its route and the per-harness override to both bubble and voice summaries', async () => {
  // Playback ends before the renderer dismisses the previous speech bubble.
  await expect.poll(bubbleText, { timeout: 5000 }).toBe('');
  const payload = {
    ...stop('これは長い返事だよ。'.repeat(35), 'summary'),
    dsh_model: { profile: 'fixture-web', provider: 'fixture', model: 'astra' },
  };
  for (const voice of [false, true]) {
    writeFileSync(
      path.join(ctx.home, 'config.json'),
      JSON.stringify({
        voice,
        avatar: true,
        bubble: true,
        tts: { port, asr: null, verifyTakes: false, spoken: { byHarness: { dsh: 'luna' } } },
      })
    );
    // The standalone DSH bridge reuses the installed Claude command.
    await hook(payload, 'claude', voiceDir);
    if (voice) await expect.poll(() => asked.at(-1), { timeout: 8000 }).toContain('まとめたよ。');
    else await expect.poll(bubbleText, { timeout: 8000 }).toBe('まとめたよ。');
  }
});

test('avatar only: an approval prompt plays her cue and shows the fixed line', async () => {
  await expect.poll(bubbleText, { timeout: 5000 }).toBe('');
  setSwitches({ voice: false, avatar: true, bubble: true });
  const before = asked.length;
  await hook({
    hook_event_name: 'PermissionRequest',
    session_id: 'appr',
    tool_name: 'Bash',
    tool_input: { command: 'git push origin main' },
  });
  await expect.poll(async () => (await state()).cue, { timeout: 5000 }).toBe('surprised');
  await expect.poll(bubbleText, { timeout: 5000 }).toBe('おじさん、コマンドの許可待ちだよ');
  expect(asked.length).toBe(before);
});

test('voice and avatar: an approval prompt is spoken with no model call', async () => {
  setSwitches({ voice: true, avatar: true, bubble: true });
  const before = asked.length;
  await hook({
    hook_event_name: 'PermissionRequest',
    session_id: 'appr2',
    tool_name: 'Edit',
    tool_input: { file_path: 'src/main/main.js' },
  });
  await expect.poll(() => asked.length, { timeout: 10_000 }).toBe(before + 1);
  expect(asked.at(-1)).toBe('おじさん、ファイル編集の許可待ちだよ。');
  await expect.poll(async () => (await state()).speaking, { timeout: 5000 }).toBe(true);
  await expect.poll(async () => (await state()).speaking, { timeout: 5000 }).toBe(false);
});

test('approval falls back to fixed text when synthesis fails after a healthy probe', async () => {
  setSwitches({ voice: true, avatar: true, bubble: true });
  failSynthesis = true;
  const before = asked.length;
  try {
    await hook({ hook_event_name: 'PermissionRequest', session_id: 'down', tool_name: 'Read' });
    await expect
      .poll(bubbleText, { timeout: 5000 })
      .toBe('おじさん、ファイル読み込みの許可待ちだよ');
    expect(asked.length).toBe(before + 1);
  } finally {
    failSynthesis = false;
  }
});

test('avatar only: a Codex approval prompt plays her cue and shows the fixed line', async () => {
  await expect.poll(bubbleText, { timeout: 5000 }).toBe('');
  setSwitches({ voice: false, avatar: true, bubble: true });
  const before = asked.length;
  await hook(
    {
      hook_event_name: 'PermissionRequest',
      session_id: 'codex-appr',
      tool_name: 'WebSearch',
      tool_input: { query: 'secret' },
    },
    'codex'
  );
  await expect.poll(async () => (await state()).cue, { timeout: 5000 }).toBe('surprised');
  await expect.poll(bubbleText, { timeout: 5000 }).toBe('おじさん、ネット検索の許可を確認中だよ');
  expect(asked.length).toBe(before);
});

test('avatar only: a DSH native approval request plays her cue and shows the fixed line', async () => {
  await expect.poll(bubbleText, { timeout: 5000 }).toBe('');
  setSwitches({ voice: false, avatar: true, bubble: true });
  const before = asked.length;
  await dshApproval({ toolName: 'read', agent: { session: { id: 'dsh-appr' } } });
  await expect.poll(async () => (await state()).cue, { timeout: 5000 }).toBe('surprised');
  await expect.poll(bubbleText, { timeout: 5000 }).toBe('おじさん、ファイル読み込みの許可待ちだよ');
  expect(asked.length).toBe(before);
  setSwitches({ voice: true, avatar: true, bubble: true });
});

test('full control: hooks stay silent, and /v1/say speaks the tagged line with its cue and tagless bubble', async () => {
  await expect.poll(bubbleText, { timeout: 5000 }).toBe('');
  setSwitches(
    { voice: true, avatar: true, bubble: true, control: true },
    { model: 'irodori-tts-v5' }
  );
  const before = asked.length;
  await hook(stop('自動ではしゃべらないよ。', 'control'));
  await new Promise((r) => setTimeout(r, 400));
  expect(asked.length).toBe(before);
  expect((await state()).speaking).toBe(false);
  expect(await bubbleText()).toBe('');

  const res = await request({
    socketPath: ctx.daemonSock,
    token: ctx.token,
    method: 'POST',
    path: '/v1/say',
    json: { text: '[囁き]しーっ、お耳を貸してね。', cue: 'pat' },
  });
  expect(res.json).toEqual({ ok: true });
  // The explicit tag reaches the v5 engine as a <whisper> scope, with no tagger call.
  await expect
    .poll(() => asked.at(-1), { timeout: 5000 })
    .toBe('<whisper>しーっ、お耳を貸してね。</whisper>');
  await expect.poll(async () => (await state()).cue, { timeout: 5000 }).toBe('pat');
  await expect.poll(bubbleText, { timeout: 5000 }).toBe('しーっ、お耳を貸してね。');
  await expect.poll(async () => (await state()).speaking, { timeout: 5000 }).toBe(false);

  const start = asked.length;
  const waited = await request({
    socketPath: ctx.daemonSock,
    token: ctx.token,
    method: 'POST',
    path: '/v1/say',
    json: { text: '[囁き]「ねえ?聞いてね。」3、2、1。', wait: true },
    timeoutMs: 15000,
  });
  expect(waited.json).toEqual({ ok: true, spoken: true });
  expect(asked.slice(start)).toEqual([
    '<whisper>「ねえ?</whisper>',
    '<whisper>聞いてね。</whisper>」',
    '<whisper>3、2、1。</whisper>',
  ]);

  // Irodori-TTS v5 free-form tags and scoped tags reach the engine; the bubble shows the words.
  const beforeTags = asked.length;
  const tagged = await request({
    socketPath: ctx.daemonSock,
    token: ctx.token,
    method: 'POST',
    path: '/v1/say',
    json: {
      text: '[囁き][gentle, intimate]<soft>おやすみなさい。</soft>[soft breathy giggle]',
      wait: true,
    },
    timeoutMs: 15000,
  });
  expect(tagged.json).toEqual({ ok: true, spoken: true });
  expect(asked.slice(beforeTags)).toEqual([
    '<whisper>[gentle, intimate]<soft>おやすみなさい。</soft>[soft breathy giggle]</whisper>',
  ]);
  await expect.poll(bubbleText, { timeout: 5000 }).toBe('おやすみなさい。');

  setSwitches({ voice: true, avatar: true, bubble: true });
});

test('quitting from the CLI turns the avatar off and closes the app', async () => {
  const closed = new Promise((r) => ctx.app.process().once('exit', r));
  const child = spawn(process.execPath, ['cli/echan.js', 'avatar', 'off'], {
    env: { ...process.env, ECHAN_HOME: ctx.home },
    stdio: 'ignore',
  });
  await new Promise((r) => child.on('close', r));
  await closed;
  const { loadFlags } = await import('../src/shared/config.js');
  expect(loadFlags(path.join(ctx.home, 'config.json'))).toEqual({
    avatar: false,
    voice: true,
    bubble: true,
    progress: false,
    control: false,
  });
});
