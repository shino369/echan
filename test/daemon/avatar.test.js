import { EventEmitter } from 'node:events';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { appClient, START_RETRY_MS, startApp } from '../../src/daemon/app.js';
import {
  BUBBLE_CHARS,
  bubbleLines,
  lineSeconds,
  showLines,
  toolHook,
} from '../../src/daemon/avatar.js';
import { loadConfig } from '../../src/voice/config.js';
import { fresh } from '../support.js';

const config = loadConfig(path.join(fresh(), 'config.json'));
const event = (/** @type {any} */ e) =>
  /** @type {any} */ ({ harness: 'claude', session: null, ...e });

describe('toolHook', () => {
  it('maps events and spots failed tool calls', () => {
    expect(toolHook(event({ event: 'pre_tool', raw: {} }))).toBe('pre_tool');
    expect(toolHook(event({ event: 'approval', raw: {} }))).toBe('approval');
    expect(toolHook(event({ event: 'stop', raw: {} }))).toBe('stop');
    expect(toolHook(event({ event: 'post_tool', raw: {} }))).toBe('post_tool');
    expect(toolHook(event({ event: 'post_tool' }))).toBe('post_tool');
    for (const raw of [
      { tool_response: { is_error: true } },
      { tool_response: { success: false } },
      { tool_response: { exit_code: 2 } },
      { tool_response: { exitCode: 1 } },
      { error: 'denied' },
    ]) {
      expect(toolHook(event({ event: 'post_tool', raw }))).toBe('post_tool_error');
    }
    expect(toolHook(event({ event: 'post_tool', raw: { tool_response: { exit_code: 0 } } }))).toBe(
      'post_tool'
    );
  });
});

describe('bubbleLines', () => {
  const deps = { harness: 'claude', log: () => {} };

  it('keeps a short reply as one or two tagged lines, with no model call', async () => {
    const parts = vi.fn();
    const lines = await bubbleLines('できたよ。テストも通ったよ。三つ目はいらないよ。', config, {
      ...deps,
      parts,
    });
    expect(parts).not.toHaveBeenCalled();
    expect(lines.map((l) => l.text)).toEqual(['できたよ。', 'テストも通ったよ。']);
    expect(lines.every((l) => l.tag === null || l.tag.startsWith('['))).toBe(true);
  });

  it('stops before the bubble limit, keeping at least one line', async () => {
    const half = 'あ'.repeat(BUBBLE_CHARS / 2) + '。';
    const lines = await bubbleLines(`${half}${half}`, { ...config, style: null }, deps);
    expect(lines).toEqual([{ text: half, tag: null }]);
  });

  it('asks the writer for a bubble-sized summary of a long reply', async () => {
    const parts = vi.fn(() => [
      Promise.resolve({
        requests: ['終わったよ。', '全部通ったよ。', '三行目。'],
        tags: ['[得意げに]', null, null],
      }),
    ]);
    const reply = 'テストを直したよ。'.repeat(20);
    const lines = await bubbleLines(reply, config, { ...deps, parts: /** @type {any} */ (parts) });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual({ text: '終わったよ。', tag: '[得意げに]' });
    expect(/** @type {any} */ (parts).mock.calls[0][1]).toMatchObject({
      speak: 'summary',
      spoken: { maxChars: BUBBLE_CHARS, minChars: BUBBLE_CHARS },
    });
  });

  it('gives nothing for a reply with nothing to say', async () => {
    expect(await bubbleLines('```js\nx()\n```', config, deps)).toEqual([]);
  });
  it('keeps progress bubbles on the fast direct path without calling the LLM writer', async () => {
    const parts = vi.fn();
    const longProgress = 'テストを確認してるよ。'.repeat(12);
    const lines = await bubbleLines(longProgress, config, {
      harness: 'codex',
      log: () => {},
      parts,
      progress: true,
    });
    expect(parts).not.toHaveBeenCalled();
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThanOrEqual(2);
    expect(lines.map((l) => l.text).join('').length).toBeLessThanOrEqual(BUBBLE_CHARS);
  });

  it('passes clean text through to the speech shaper and the writer', async () => {
    expect(await bubbleLines('できたよ。', config, { ...deps, clean: true })).toHaveLength(1);

    const parts = vi.fn(() => [
      Promise.resolve({ requests: ['終わったよ。'], tags: ['[得意げに]'] }),
    ]);
    const longReply = 'テストを直したよ。'.repeat(20);
    const lines = await bubbleLines(longReply, config, {
      ...deps,
      clean: true,
      parts: /** @type {any} */ (parts),
    });
    expect(lines[0].text).toBe('終わったよ。');
    expect(/** @type {any} */ (parts).mock.calls[0][2]).toMatchObject({ clean: true });
  });
});

describe('showLines', () => {
  it('shows each line for its reading time and stops when cancelled', async () => {
    const send = vi.fn(async () => true);
    const sleep = vi.fn(async () => {});
    let alive = true;
    await showLines(
      [
        { text: 'できたよ。', tag: '[優しく]' },
        { text: 'つぎ。', tag: null },
      ],
      { send, isAlive: () => alive, sleep }
    );
    expect(send.mock.calls.map((c) => /** @type {any} */ (c)[0])).toEqual([
      { text: 'できたよ。', for: 2.1, tag: '[優しく]' },
      { text: 'つぎ。', for: 2 },
    ]);
    expect(sleep).toHaveBeenCalledWith(2100);
    alive = false;
    await showLines([{ text: 'x', tag: null }], { send, isAlive: () => alive, sleep });
    expect(send).toHaveBeenCalledTimes(2);
    expect(lineSeconds('あ'.repeat(100))).toBe(8);
  });

  it('waits with a real timer by default', async () => {
    vi.useFakeTimers();
    try {
      const done = showLines([{ text: 'x', tag: null }], {
        send: async () => true,
        isAlive: () => true,
      });
      await vi.advanceTimersByTimeAsync(2000);
      await done;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('appClient', () => {
  it('checks health, sends commands, and logs refusals', async () => {
    const log = vi.fn();
    const request = vi.fn(async (/** @type {any} */ o) =>
      o.path === '/v1/health' ? { status: 200 } : { status: 400, json: { error: 'unknown cue' } }
    );
    const app = appClient({
      socketPath: '/s',
      startApp: vi.fn(),
      log,
      request: /** @type {any} */ (request),
    });
    expect(await app.alive()).toBe(true);
    expect(await app.ensure()).toBe(true);
    expect(await app.send({ cue: 'dance' })).toBe(false);
    expect(log).toHaveBeenCalledWith('app refused {"cue":"dance"}: unknown cue');
    const down = appClient({
      socketPath: '/s',
      startApp: vi.fn(),
      log,
      request: async () => Promise.reject(new Error('ENOENT')),
    });
    expect(await down.alive()).toBe(false);
    expect(await down.send({ hook: 'stop' })).toBe(false);
  });

  it('starts the app at most once a minute while it is down', async () => {
    let t = 0;
    const startApp = vi.fn();
    const log = vi.fn();
    const app = appClient({
      socketPath: '/s',
      startApp,
      log,
      now: () => t,
      request: async () => ({ status: 503 }),
    });
    expect(await app.ensure()).toBe(false);
    t = START_RETRY_MS - 1;
    await app.ensure();
    expect(startApp).toHaveBeenCalledOnce();
    t = START_RETRY_MS;
    await app.ensure();
    expect(startApp).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith('starting the app');
    const broken = appClient({
      socketPath: '/s',
      startApp: () => {
        throw new Error('no electron');
      },
      log,
      request: async () => ({ status: 503 }),
    });
    await broken.ensure();
    expect(log).toHaveBeenCalledWith('app start: no electron');
  });
});

describe('startApp', () => {
  it('runs this clone with the electron binary, detached, without ELECTRON_RUN_AS_NODE', () => {
    const prev = process.env.ELECTRON_RUN_AS_NODE;
    process.env.ELECTRON_RUN_AS_NODE = '1';
    try {
      const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
      const run = vi.fn(() => child);
      startApp(/** @type {any} */ (run), () => '/fake/electron');
      const [bin, args, options] = /** @type {any} */ (run).mock.calls[0];
      expect(bin).toBe('/fake/electron');
      expect(args).toEqual([path.resolve('.') + path.sep]);
      expect(options).toMatchObject({ detached: true, stdio: 'ignore', windowsHide: true });
      expect(options.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
      // Marks CLI/daemon launches, so the app honors the avatar switch once its socket is up.
      expect(options.env.ECHAN_LAUNCHED).toBe('1');
      expect(child.unref).toHaveBeenCalled();
      child.emit('error', new Error('ignored'));
    } finally {
      if (prev === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
      else process.env.ELECTRON_RUN_AS_NODE = prev;
    }
  });
});
