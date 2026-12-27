import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fresh } from '../support.js';
import { voxCommand, voxInput } from '../../src/voice/vox.js';
import { PassThrough } from 'node:stream';
import { loadConfig } from '../../src/voice/config.js';
import { speakJob } from '../../src/voice/say.js';
import { wavFile } from '../../src/voice/voice.js';
import { spawn } from 'node:child_process';
import { afterEach, test, expect, vi } from 'vitest';
import { warmVoice, englishTake, stopEnglish, workerCommand } from '../../src/voice/english.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
const config = { speech: 'speech', synthTimeoutMs: 5000 };
function stub(delayClose = false) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  if (!delayClose) child.kill.mockImplementation(() => child.emit('close', 0));
  vi.mocked(spawn).mockReturnValueOnce(/** @type {any} */ (child));
  const send = (/** @type {object} */ x) => child.stdout.write(JSON.stringify(x) + '\n');
  const ready = (rate = 24000) =>
    send({ type: 'ready', model: { sample_rate: rate }, protocol: 4 });
  const result = () => {
    send({ type: 'progress' });
    send({ type: 'chunk', pcm: 'AQI=' });
    send({ type: 'end', stop: 'complete', samples: 1 });
  };
  return { child, send, ready, result };
}
afterEach(() => {
  stopEnglish();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

test('Vox finds the latest local build or falls back to PATH', () => {
  const home = fresh();
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.stubEnv('ECHAN_VOX_SERVER', undefined);
  vi.stubEnv('ECHAN_VOX_DIR', home);
  const exe = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  expect(voxCommand()[0]).toBe(exe);
  const root = path.join(home, '.local', 'share', 'llama.cpp');
  for (const build of ['b9', 'b10', 'b11', 'other']) {
    const dir = path.join(root, build);
    mkdirSync(dir, { recursive: true });
    if (build !== 'b11') writeFileSync(path.join(dir, exe), '');
  }
  expect(voxCommand().slice(0, 3)).toEqual([
    path.join(root, 'b10', exe),
    '-m',
    path.join(home, 'VoxCPM2-BF16.gguf'),
  ]);
});
test('uses an authenticated local Vox server, switches Sugar and Air per line and cancels on switch', async () => {
  const zh = { ...config, language: /** @type {const} */ ('zh') };
  const { child } = stub();
  const fetch = vi.fn(async () => new Response(wavFile(Buffer.alloc(160), 48000)));
  vi.stubGlobal('fetch', fetch);
  vi.stubEnv('ECHAN_VOX_SERVER', 'test-server');
  const first = englishTake(zh, '軟體更新了。', false, undefined, () => true);
  expect(spawn).toHaveBeenCalledWith(
    'test-server',
    expect.arrayContaining(['--host', '127.0.0.1', '--port', '0', '--no-ui']),
    expect.anything()
  );
  expect(JSON.stringify(vi.mocked(spawn).mock.calls[0][1])).not.toContain('軟體');
  child.stderr.write('loading model\nlistening on http://localhost:58341\n');
  await expect(first).resolves.toMatchObject({ rate: 48000, pcm: Buffer.alloc(160) });
  child.stdout.write('listening on http://localhost:12345\n');
  await englishTake(zh, '晚安。', true, undefined, () => true);
  await englishTake(zh, '晚安。', true, 7, () => true);
  await englishTake(zh, '軟體更新了。', false, undefined, () => true);
  expect(spawn).toHaveBeenCalledTimes(1);
  const calls = /** @type {any[]} */ (fetch.mock.calls);
  expect(calls[0][0]).toBe('http://127.0.0.1:58341/tts');
  const env = /** @type {any} */ (vi.mocked(spawn).mock.calls[0][2]).env;
  expect(env.LLAMA_API_KEY).toMatch(/^[a-f0-9-]{36}$/);
  expect(calls[0][1].headers.authorization).toBe('Bearer ' + env.LLAMA_API_KEY);
  expect(calls[1][0]).toBe(calls[0][0]);
  expect(calls[0][1].redirect).toBe('error');
  const normal = JSON.parse(calls[0][1].body);
  expect(normal.input).toContain('软体更新了。');
  expect(normal.speaker_ref_b64.length).toBeGreaterThan(1000);
  expect(normal.seed).toBe(42);
  const air = JSON.parse(calls[1][1].body);
  expect(air.input).toBe('(whispers with a cute, shy smile)晚安。');
  expect(air.seed).toBe(13);
  expect(air.temperature).toBe(0.85);
  expect(air.speaker_ref_b64 === normal.speaker_ref_b64).toBe(false);
  const ref = readFileSync(
    new URL('../../src/voice/voices/echan-zh-air.wav', import.meta.url),
    'base64'
  );
  expect(air.speaker_ref_b64 === ref).toBe(true);
  expect(JSON.parse(calls[2][1].body)).toEqual({ ...air, seed: 7 });
  expect(JSON.parse(calls[3][1].body)).toEqual(normal);
  const next = stub();
  const en = englishTake(config, 'Hey.', false, 13, () => true);
  expect(child.kill).toHaveBeenCalledOnce();
  next.ready();
  next.result();
  await en;
});
test.each(['http', 'bad wav', 'cancelled'])('tears down Vox on %s', async (reason) => {
  const { child } = stub();
  const fetch = vi.fn(async () => new Response('bad', { status: reason === 'http' ? 500 : 200 }));
  vi.stubGlobal('fetch', fetch);
  const first = englishTake({ ...config, language: 'zh' }, '測試', false, 13, () => true);
  child.stderr.write('listening on http://127.0.0.1:58912\n');
  if (reason === 'cancelled') stopEnglish();
  await expect(first).rejects.toThrow('VoxCPM2');
  expect(child.kill).toHaveBeenCalledOnce();
});

test.each([
  ['Good news! All the tests passed.', 'joyful'],
  ['All 45 tests passed.', 'joyful'],
  ['Both checks passed.', 'joyful'],
  ['The build passed on Linux.', 'joyful'],
  ['I will check whether all tests passed.', null],
  ['Only 2 of 100 tests passed.', null],
  ['2 of 100 tests passed.', null],
  ['A few tests passed.', null],
  ['I need to know whether it works now.', null],
  ['The log should say all tests passed.', null],
  ['Nice work!', 'joyful'],
  ['We did it! It finally works!', 'excited'],
  ['I can’t wait to show you!', 'excited'],
  ['Oh, wow! Did you see that?', 'surprised'],
  ['Really?!', 'surprised'],
  ['You can take a break. I’ll be right here.', 'tender'],
  ['Thanks for waiting.', 'tender'],
  ['Let me take a closer look at that.', 'contemplative'],
  ['I’m checking the audio now.', 'contemplative'],
  ['Uh oh, the build failed again.', 'nervous'],
  ['The tests failed.', 'nervous'],
  ["I'm sorry. That didn't go as planned.", 'sad'],
  ['The temperature is 5.4°C.', null],
  ['The tests have not passed.', null],
  ['No tests failed.', null],
  ['Not all tests passed.', null],
  ['None of the checks passed.', null],
  ['Neither of the tests passed.', null],
  ['Zero checks passed.', null],
  ['0 tests passed.', null],
  ['0 out of 12 tests passed.', null],
  ['The report lists failures and error codes.', null],
  ['Did all the tests pass?', null],
  ['[joyful] Good news!', null],
])('selects a local Kitten expression for %s', async (text, emotion) => {
  const { child, ready, result } = stub();
  const take = englishTake(config, text, false, undefined, () => true, true);
  ready();
  const request = JSON.parse(child.stdin.read());
  result();
  await take;
  expect(request.text).toBe(emotion ? '[' + emotion + '] ' + text : text);
  expect(Boolean(request.expressive)).toBe(Boolean(emotion));
  expect(request.seed).toBe(13);
});

test('automatic delivery stays out of the bubble, QA and explicit lines', async () => {
  const voice = loadConfig('stub', {
    read: () => JSON.stringify({ tts: { language: 'en', verifyTakes: true, gapMs: 0, fadeMs: 0 } }),
  });
  const { child, ready } = stub();
  const updates = ['Let me check the results.', 'Good news! All the tests passed.'];
  const onLine = vi.fn();
  const play = vi.fn();
  const log = vi.fn();
  const asr = vi.fn(async () => Response.json({ text: updates[1] }));
  vi.stubGlobal('fetch', asr);
  const deps = { play, onLine, log, isAlive: () => true };
  const lines = [
    { text: updates[0], progress: true, tag: '[contemplative] ' },
    { text: updates[1], tag: '[joyful] ' },
    { text: updates[1], manual: true, tag: '' },
    { text: updates[1], disable: true, tag: '' },
  ];
  for (const [i, line] of lines.entries()) {
    const pending = speakJob(
      {
        harness: 'codex',
        requests: [line.text],
        progress: line.progress,
        ...(line.manual && { tags: [null] }),
      },
      line.disable ? { ...voice, style: null } : voice,
      deps
    );
    if (i === 0) await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    if (i === 0) ready();
    await vi.waitFor(() => expect(child.stdin.readableLength).toBeGreaterThan(0));
    const request = JSON.parse(child.stdin.read());
    child.stdout.write(
      JSON.stringify({ type: 'chunk', pcm: Buffer.alloc(24000 * 2 * 4).toString('base64') }) + '\n'
    );
    child.stdout.write(
      JSON.stringify({ type: 'end', stop: 'complete', samples: 24000 * 4 }) + '\n'
    );
    await pending;
    expect(request.text).toBe(line.tag + line.text);
    expect(Boolean(request.fast)).toBe(!line.manual);
    expect(onLine).toHaveBeenLastCalledWith(line.text);
    expect(asr).toHaveBeenCalledTimes(i);
  }
  expect(spawn).toHaveBeenCalledOnce();
  expect(play).toHaveBeenCalledTimes(lines.length);
  expect(log).not.toHaveBeenCalled();
});

test('reuses ref34, passes text only through stdin, changes retry seed and closes idle worker', async () => {
  vi.useFakeTimers();
  const { child, ready, result } = stub();
  const text = 'hello "Shino"\nthere';
  const first = englishTake(config, text, false, undefined, () => true);
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(vi.mocked(spawn).mock.calls)).not.toContain('Shino');
  ready();
  expect(JSON.parse(child.stdin.read())).toMatchObject({ text, seed: 13 });
  result();
  await expect(first).resolves.toEqual({ pcm: Buffer.from([1, 2]), rate: 24000 });
  const second = englishTake(config, 'again', false, 7, () => true);
  expect(JSON.parse(child.stdin.read()).seed).toBe(7);
  result();
  await second;
  expect(spawn).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(60001);
  expect(child.kill).toHaveBeenCalledOnce();
});
test.each([true, false])(
  'a final can reuse Kitten after superseding progress while loading=%s',
  async (loading) => {
    const { child, ready, result } = stub();
    const first = englishTake(config, 'stale', false, undefined, () => true);
    const rejected = expect(first).rejects.toThrow('cancelled');
    if (!loading) {
      ready();
      expect(JSON.parse(child.stdin.read()).text).toBe('stale');
    }
    const final = englishTake(config, 'fresh', false, undefined, () => true);
    if (loading) ready();
    else {
      expect(child.stdin.read()).toBeNull();
      result();
    }
    await rejected;
    expect(spawn).toHaveBeenCalledOnce();
    expect(JSON.parse(child.stdin.read()).text).toBe('fresh');
    child.stdout.write(JSON.stringify({ type: 'chunk', pcm: 'AwQ=' }) + '\n');
    child.stdout.write(JSON.stringify({ type: 'end', stop: 'complete', samples: 1 }) + '\n');
    await expect(final).resolves.toMatchObject({ pcm: Buffer.from([3, 4]) });
    expect(child.kill).not.toHaveBeenCalled();
  }
);
test('keeps Kitten warm across tool calls when progress is enabled, then releases it', async () => {
  vi.useFakeTimers();
  const { child, ready, result } = stub();
  const cfg = { ...config, language: 'en', progress: { enabled: true } };
  const first = englishTake(cfg, 'first', false, undefined, () => true);
  ready();
  result();
  await first;
  vi.advanceTimersByTime(90000);
  expect(child.kill).not.toHaveBeenCalled();
  const second = englishTake(cfg, 'next', false, undefined, () => true);
  result();
  await second;
  expect(spawn).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(300001);
  expect(child.kill).toHaveBeenCalledOnce();
});
test.each(['fatal', 'exit', 'stop', 'stale'])(
  'protects a final while discarding failed progress: %s',
  async (kind) => {
    const old = stub(true);
    let alive = true;
    const progress = englishTake(config, 'progress', false, undefined, () => alive);
    old.ready();
    expect(JSON.parse(old.child.stdin.read()).text).toBe('progress');
    const rejected = expect(progress).rejects.toThrow('cancelled');
    const final = englishTake(config, 'final', false, undefined, () => alive);
    const handled = final.catch((e) => e);
    const active = kind === 'fatal' || kind === 'exit';
    const next = active ? stub() : null;
    if (kind === 'stale') alive = false;
    if (kind === 'stop') stopEnglish();
    if (kind !== 'exit') old.send({ type: 'fatal', error: { code: 'ValueError' } });
    old.child.emit('close', 1);
    await rejected;
    if (next) {
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
      next.ready();
      expect(JSON.parse(next.child.stdin.read()).text).toBe('final');
      next.result();
      await expect(final).resolves.toMatchObject({ rate: 24000 });
    } else {
      expect(await handled).toBeInstanceOf(Error);
      expect(spawn).toHaveBeenCalledOnce();
    }
  }
);
test('switching to Drama cancels old audio and repeats the whisper instruction', async () => {
  const before = stub(true);
  const first = englishTake(config, 'old', false, undefined, () => true);
  const next = stub();
  const second = englishTake(config, 'rest', true, undefined, () => true);
  await expect(first).rejects.toThrow('cancelled');
  expect(before.child.kill).toHaveBeenCalledOnce();
  expect(spawn).toHaveBeenCalledTimes(1);
  before.child.emit('close', 0);
  await Promise.resolve();
  expect(spawn).toHaveBeenCalledTimes(2);
  next.ready(44100);
  expect(JSON.parse(next.child.stdin.read())).toMatchObject({
    text: '[whispers] rest',
    seed: 42,
    voice: 'echan',
  });
  next.result();
  await expect(second).resolves.toMatchObject({ rate: 44100 });
});
test.each(['stop', 'stale', 'timeout', 'superseded'])(
  'never overlaps a closing worker on %s',
  async (reason) => {
    vi.useFakeTimers();
    const old = stub(true);
    const first = englishTake(config, 'old', true, 1, () => true);
    old.ready();
    old.result();
    await first;
    let live = true;
    const switching = englishTake(config, 'replacement', false, 1, () => live);
    const rejected = expect(switching).rejects.toThrow(
      reason === 'timeout' ? /timeout/ : /cancelled/
    );
    expect(spawn).toHaveBeenCalledTimes(1);
    if (reason === 'stop') stopEnglish();
    if (reason === 'stale') live = false;
    if (reason === 'timeout') {
      await vi.advanceTimersByTimeAsync(5100);
      expect(old.child.kill).toHaveBeenCalledWith('SIGKILL');
      await rejected;
    }
    const latest =
      reason === 'superseded' ? englishTake(config, 'latest', false, 1, () => true) : null;
    const next = stub();
    old.child.emit('close', 0);
    await rejected;
    if (latest) {
      next.ready();
      next.result();
      await latest;
    }
    expect(spawn).toHaveBeenCalledTimes(latest ? 2 : 1);
  }
);
test('stops promptly when a job is interrupted', async () => {
  vi.useFakeTimers();
  const { child } = stub();
  let live = true;
  const take = englishTake(config, 'old', false, undefined, () => live);
  live = false;
  vi.advanceTimersByTime(105);
  await expect(take).rejects.toThrow('cancelled');
  expect(child.kill).toHaveBeenCalledOnce();
  await expect(englishTake(config, 'dead', false, 1, () => false)).rejects.toThrow('cancelled');
});
test('kills on timeout and allows a new request', async () => {
  vi.useFakeTimers();
  const { child } = stub();
  const take = englishTake(config, 'wait', false, undefined, () => true);
  vi.advanceTimersByTime(5001);
  await expect(take).rejects.toThrow('timeout');
  expect(child.kill).toHaveBeenCalledOnce();
  const next = stub();
  const retry = englishTake(config, 'retry', false, 13, () => true);
  next.ready();
  next.result();
  await expect(retry).resolves.toMatchObject({ rate: 24000 });
});
test.each(['spawn', 'exit', 'input', 'output', 'fatal', 'invalid', 'truncated', 'protocol', 'odd'])(
  'rejects %s errors without stale audio',
  async (kind) => {
    const { child, send, ready } = stub();
    const take = englishTake(config, 'private', false, undefined, () => true);
    if (kind === 'spawn') child.emit('error', new Error('no'));
    if (kind === 'exit') child.emit('close', 1);
    if (kind === 'input') child.stdin.emit('error', new Error('EPIPE'));
    if (kind === 'output') child.stdout.emit('error', new Error('no'));
    if (kind === 'fatal') send({ type: 'fatal', error: { code: 'model_file' } });
    if (kind === 'invalid') child.stdout.write('garbage\n');
    if (kind === 'truncated') send({ type: 'end', stop: 'complete', samples: 1 });
    if (kind === 'protocol') ready(0);
    if (kind === 'odd') {
      ready();
      send({ type: 'chunk', pcm: 'AQ==' });
    }
    await expect(take).rejects.toThrow('KittenTTS');
    expect(child.kill).toHaveBeenCalledOnce();
    child.emit('exit', 1);
  }
);
test('uses explicit interpreter, cache and whisper weights without shell parsing', () => {
  vi.stubEnv('ECHAN_KITTEN_PYTHON', '/test dir/python');
  vi.stubEnv('ECHAN_KITTEN_CACHE', '/test dir/cache');
  vi.stubEnv('ECHAN_ENGLISH_DRAMA', '/test dir/drama.gguf');
  expect(workerCommand('speech', false)).toEqual([
    '/test dir/python',
    '-I',
    '-u',
    expect.stringMatching(/kitten\.py$/),
    '/test dir/cache',
  ]);
  expect(workerCommand('speech', true)).toEqual([
    'speech',
    'worker',
    '/test dir/drama.gguf',
    '--add-voice',
    expect.stringMatching(/whisper\.voice\.gguf$/),
  ]);
});
test('a Mandarin final replaces pending progress without restarting Vox or playing stale audio', async () => {
  const { child } = stub();
  const zh = { ...config, language: 'zh', progress: { enabled: true } };
  const fetch = vi.fn(
    async (_url, init) =>
      new Promise((resolve, reject) => {
        if (JSON.parse(init.body).input.includes('检查'))
          init.signal.addEventListener('abort', () => reject(Error('aborted')));
        else resolve(new Response(wavFile(Buffer.alloc(160, 1), 48000)));
      })
  );
  vi.stubGlobal('fetch', fetch);
  const old = englishTake(zh, '我先檢查設定。', false, undefined, () => true, true);
  child.stderr.write('listening on http://localhost:58818\n');
  const cancelled = expect(old).rejects.toThrow('cancelled');
  const next = englishTake(zh, '好消息！全部通過了。', false, undefined, () => true, true);
  await cancelled;
  await expect(next).resolves.toMatchObject({ rate: 48000 });
  expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
  expect(JSON.parse(fetch.mock.calls[0][1].body).input).toContain('思考');
  expect(JSON.parse(fetch.mock.calls[1][1].body).input).toContain('开心');
  expect(spawn).toHaveBeenCalledOnce();
  expect(child.kill).not.toHaveBeenCalled();
});

test('Kitten keeps the selected expression but falls back to stable sampling on retry', async () => {
  const { child, ready, result } = stub();
  const first = englishTake(config, 'Nice work!', false, 7, () => true, true);
  ready();
  const request = JSON.parse(child.stdin.read());
  result();
  await first;
  expect(request).toMatchObject({ text: '[joyful] Nice work!', seed: 7, expressive: false });
  expect(request.fast).toBeFalsy();
});
test.each(['en', 'zh'])(
  'loads %s before the first line without synthesizing anything',
  async (lang) => {
    vi.useFakeTimers();
    const { child, ready, result } = stub();
    const cfg = { ...config, language: lang, progress: { enabled: true } };
    const fetch = vi.fn(async () => new Response(wavFile(Buffer.alloc(2400, 1), 48000)));
    vi.stubGlobal('fetch', fetch);
    warmVoice(cfg);
    expect(spawn).toHaveBeenCalledOnce();
    if (lang === 'en') ready();
    else child.stderr.write('listening on http://localhost:59595\n');
    vi.advanceTimersByTime(200000);
    warmVoice(cfg);
    vi.advanceTimersByTime(120000);
    expect(child.kill).not.toHaveBeenCalled();
    expect(child.stdin.read()).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    const take = englishTake(cfg, 'Ready', false, undefined, () => true);
    if (lang === 'en') {
      expect(JSON.parse(child.stdin.read()).text).toBe('Ready');
      result();
    }
    await take;
    expect(spawn).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(300001);
    expect(child.kill).toHaveBeenCalledOnce();
  }
);
test('a real line can arrive during warmup, and stopping releases the preloaded worker', async () => {
  warmVoice({ ...config, language: 'ja' });
  expect(spawn).not.toHaveBeenCalled();
  const { child, ready, result } = stub();
  warmVoice({ ...config, language: 'en' });
  const take = englishTake(config, 'Current', false, undefined, () => true);
  warmVoice({ ...config, language: 'zh' });
  ready();
  expect(JSON.parse(child.stdin.read()).text).toBe('Current');
  result();
  await take;
  stopEnglish();
  expect(child.kill).toHaveBeenCalledOnce();
  expect(spawn).toHaveBeenCalledOnce();
});

test('prompt replaces an idle whisper model, never overlaps it or synthesizes a dummy line', async () => {
  const old = stub(true);
  const line = englishTake(config, 'Good night.', true, undefined, () => true);
  old.ready(44100);
  old.result();
  await line;
  const next = stub();
  const loading = warmVoice({ ...config, language: 'en' });
  expect(old.child.kill).toHaveBeenCalledOnce();
  expect(spawn).toHaveBeenCalledOnce();
  old.child.emit('close', 0);
  await loading;
  expect(spawn).toHaveBeenCalledTimes(2);
  next.ready();
  expect(next.child.stdin.read()).toBeNull();
  const take = englishTake(config, 'Hello!', false, undefined, () => true);
  expect(JSON.parse(next.child.stdin.read()).text).toBe('Hello!');
  next.result();
  await take;
  expect(spawn).toHaveBeenCalledTimes(2);
});

test('stopping during a language switch cancels the background load', async () => {
  const old = stub(true);
  await warmVoice({ ...config, language: 'zh' });
  const switching = warmVoice({ ...config, language: 'en' });
  expect(old.child.kill).toHaveBeenCalledOnce();
  stopEnglish();
  old.child.emit('close', 0);
  await switching;
  expect(spawn).toHaveBeenCalledOnce();
});

test('a prompt honors the new idle timeout when progress was turned off', async () => {
  vi.useFakeTimers();
  const { child } = stub();
  await warmVoice({ ...config, language: 'en', progress: { enabled: true } });
  await warmVoice({ ...config, language: 'en', progress: { enabled: false } });
  vi.advanceTimersByTime(60001);
  expect(child.kill).toHaveBeenCalledOnce();
});

test.each([
  '測試並沒有都通過。',
  '這次有 0 項測試成功了。',
  '這次有 ０ 項測試成功了。',
  '這次有零個測試成功了。',
  '我會確認所有測試是否都通過。',
  '要看看能否全部通過。',
  '我只看到兩個測試成功了。',
  '如果都通過了就會通知你。',
  '不是所有測試都通過。',
  '好消息？測試未通過。',
  '測試全部通過了嗎？',
  '沒有成功了。',
  '絕對不是好消息。',
])('never celebrates a negated or uncertain Mandarin result in %s', (line) => {
  const request = JSON.parse(voxInput(line, false, undefined, true));
  expect(request.input).not.toContain('开心');
});

test.each([
  ['好消息！測試都通過了。', '开心'],
  ['這次有 10 項測試都通過了。', '开心'],
  ['這次有 １０ 項測試都通過了。', '开心'],
  ['這次有 10,000 項測試都通過了。', '开心'],
  ['測試都通過了。', '开心'],
  ['我先檢查設定。', '思考'],
  ['謝謝你，辛苦了。', '安慰'],
  ['抱歉，測試失敗了。', '担心'],
  ['咦，怎麼會這樣？', '惊讶'],
])('directs automatic Mandarin locally for %s', (line, direction) => {
  expect(JSON.parse(voxInput(line, false, undefined, true)).input).toContain(direction);
  expect(JSON.parse(voxInput(line, false, undefined, false)).input).not.toContain(direction);
  expect(JSON.parse(voxInput(line, true, undefined, true)).input).toMatch(/^\(whispers/);
});

test('remaking a failed automatic take sentence by sentence uses stable, ordinary decoding', async () => {
  const voice = loadConfig('stub', {
    read: () => JSON.stringify({ tts: { language: 'en', gapMs: 0, fadeMs: 0 } }),
  });
  const { child, ready, send } = stub();
  const pending = speakJob(
    { requests: ['Good news! All the tests passed.'], harness: 'codex', progress: true },
    voice,
    {
      isAlive: () => true,
      play: vi.fn(),
      log: vi.fn(),
    }
  );
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
  ready();
  const calls = [];
  for (const samples of [10, 48000, 72000]) {
    await vi.waitFor(() => expect(child.stdin.readableLength).toBeGreaterThan(0));
    calls.push(JSON.parse(child.stdin.read()));
    send({ type: 'chunk', pcm: Buffer.alloc(samples * 2, 1).toString('base64') });
    send({ type: 'end', stop: 'complete', samples });
  }
  await pending;
  expect(calls.map((c) => c.text)).toEqual([
    '[joyful] Good news! All the tests passed.',
    '[joyful] Good news!',
    '[joyful] All the tests passed.',
  ]);
  expect(calls.map((c) => Boolean(c.fast))).toEqual([true, false, false]);
  expect(calls.map((c) => c.expressive)).toEqual([true, false, false]);
});

test.each(['en', 'zh'])(
  'normalizes full-width numeric input only for the %s voice, keeping the original bubble',
  async (language) => {
    const voice = loadConfig('stub', {
      read: () => JSON.stringify({ tts: { language, gapMs: 0, fadeMs: 0 } }),
    });
    const { child, ready, send } = stub();
    const text =
      language === 'en'
        ? '０ tests passed. Only ５．４％ left.'
        : '溫度是 ５．４℃，濕度是 ５０％。';
    const fetch = vi.fn(async () => new Response(wavFile(Buffer.alloc(48000 * 8, 1), 48000)));
    vi.stubGlobal('fetch', fetch);
    const onLine = vi.fn();
    const pending = speakJob({ requests: [text], progress: true, harness: 'codex' }, voice, {
      isAlive: () => true,
      play: vi.fn(),
      onLine,
      log: vi.fn(),
    });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    if (language === 'en') {
      ready();
      const request = JSON.parse(child.stdin.read());
      send({ type: 'chunk', pcm: Buffer.alloc(48000 * 4, 1).toString('base64') });
      send({ type: 'end', stop: 'complete', samples: 24000 * 4 });
      await pending;
      expect(request.text).toBe('0 tests passed. Only 5.4% left.');
    } else {
      child.stderr.write('listening on http://localhost:58830\n');
      await pending;
      const calls = /** @type {any[]} */ (fetch.mock.calls);
      expect(JSON.parse(calls[0][1].body).input).toContain('温度是 5.4°C，湿度是 50%。');
    }
    expect(onLine).toHaveBeenCalledWith(text);
  }
);

test('gives each model a familiar spoken form of large counts and negative temperatures', async () => {
  const { child, ready, result } = stub();
  const line = 'I checked 10000 files. Ticket #12345, code 01234.';
  const take = englishTake(config, line, false, undefined, () => true, true);
  ready();
  const request = JSON.parse(child.stdin.read());
  result();
  await take;
  expect(request.text).toBe('I checked 10,000 files. Ticket #12345, code 01234.');
});
test.each([
  ['總共有 10,000 個測試。', '总共有 10000 个测试。'],
  ['今天降到 -2°C。', '今天降到 负2摄氏度。'],
  ['今天降到 −1.5°F。', '今天降到 负1.5华氏度。'],
  ['編號 00123，範圍 1-5。', '编号 00123，范围 1-5。'],
])('gives Vox unambiguous numbers for %s', (text, spoken) => {
  expect(JSON.parse(voxInput(text, false, undefined, true)).input).toContain(spoken);
});

test.each([true, false])(
  'one Sugar direction follows the entire Mandarin job (progress %s)',
  async (progress) => {
    const voice = loadConfig('stub', {
      read: () => JSON.stringify({ tts: { language: 'zh', asr: false, gapMs: 0, fadeMs: 0 } }),
    });
    const { child } = stub();
    /** @type {string[]} */
    const inputs = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        inputs.push(JSON.parse(init.body).input);
        return new Response(wavFile(Buffer.alloc(48000 * 12, 2), 48000));
      })
    );
    const onLine = vi.fn();
    const speak = (/** @type {string[]} */ requests, config = voice) =>
      speakJob({ requests, harness: 'codex', progress }, config, {
        isAlive: () => true,
        play: vi.fn(),
        log: vi.fn(),
        onLine,
      });
    const parts = [
      '好消息，所有測試都通過了。',
      '接著我會把剛才的結果整理好，再一項一項確認畫面。',
      '這裡還有幾個細節。',
    ];
    const started = speak([parts[0] + parts[1], parts[2]]);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    child.stderr.write('listening on http://localhost:58818\n');
    await started;
    expect(onLine.mock.calls.flat()).toEqual(parts);
    const cue = (/** @type {string} */ line) => line.split(')')[0];
    expect(cue(inputs[0])).toContain('开心');
    expect(inputs.map(cue)).toEqual(Array(3).fill(cue(inputs[0])));
    await speak(['全部通過了。', '但有一項還沒測試。']);
    expect(cue(inputs[3])).not.toContain('开心');
    expect(cue(inputs[4])).toBe(cue(inputs[3]));
    await speak(['抱歉，測試失敗了。']);
    expect(cue(inputs[5])).toContain('担心');
    await speak(['測試都通過了。'], { ...voice, style: null });
    expect(inputs[6]).toBe(JSON.parse(voxInput('測試都通過了。', false, undefined)).input);
    await speak(['總共執行了 10', '0項測試成功了。']);
    expect(cue(inputs[7])).not.toContain('开心');
    expect(cue(inputs[8])).toBe(cue(inputs[7]));
  }
);

test('Mandarin split retries keep the job direction and original bubble text', async () => {
  const voice = loadConfig('stub', {
    read: () => JSON.stringify({ tts: { language: 'zh', gapMs: 0, fadeMs: 0 } }),
  });
  const { child } = stub();
  /** @type {string[]} */
  const inputs = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, init) => {
      inputs.push(JSON.parse(init.body).input);
      return new Response(wavFile(Buffer.alloc(inputs.length === 1 ? 4800 : 48000 * 6, 3), 48000));
    })
  );
  const parts = ['謝謝你，辛苦了。', '今天也一起看星星吧。'];
  const onLine = vi.fn();
  const done = speakJob({ requests: [parts.join('')], harness: 'codex', progress: true }, voice, {
    isAlive: () => true,
    play: vi.fn(),
    log: vi.fn(),
    onLine,
  });
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
  child.stderr.write('listening on http://localhost:58818\n');
  await done;
  expect(inputs).toHaveLength(3);
  expect(inputs.every((text) => text.includes('安慰'))).toBe(true);
  expect(onLine.mock.calls.flat()).toEqual(parts);
});

test('only the Drama whisper worker receives the selected speech device', () => {
  expect(workerCommand('speech', true, 'gpu 0')).toEqual(
    expect.arrayContaining(['--device', 'gpu 0'])
  );
  expect(workerCommand('speech', false, 'gpu 0')).not.toContain('--device');
});
