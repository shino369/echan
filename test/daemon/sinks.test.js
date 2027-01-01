import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, test, vi } from 'vitest';
import { appSink, playerSink } from '../../src/daemon/sinks.js';

/** A fake player process: records stdin, closes when stdin ends or on kill. */
function fakeSpawn() {
  /** @type {any[]} */
  const procs = [];
  const spawn = vi.fn((cmd, args) => {
    const proc = /** @type {any} */ (new EventEmitter());
    proc.cmd = cmd;
    proc.args = args;
    proc.bytes = 0;
    proc.stdin = new PassThrough();
    proc.stdin.on('data', (/** @type {Buffer} */ d) => (proc.bytes += d.length));
    proc.stdin.on('finish', () => setImmediate(() => proc.emit('close', 0)));
    proc.kill = vi.fn(() => proc.emit('close', null));
    procs.push(proc);
    return proc;
  });
  return { spawn: /** @type {any} */ (spawn), procs };
}

/** @param {number} ms @param {number} [rate] */
const pcm = (ms, rate = 8000) => Buffer.alloc(Math.round((rate * ms) / 1000) * 2);

describe('playerSink', () => {
  it('starts ffplay on the first audio and drains it on finish', async () => {
    const { spawn, procs } = fakeSpawn();
    const sink = playerSink({ player: null, leadMs: 0 }, { spawn, log: () => {} });
    sink.play(pcm(100), 8000);
    sink.play(pcm(100), 8000);
    expect(procs).toHaveLength(1);
    expect(procs[0].cmd).toBe('ffplay');
    expect(procs[0].args).toContain('8000');
    await sink.finish();
    // two sentences plus the drain silence
    expect(procs[0].bytes).toBeGreaterThan(pcm(200).length);
  });

  it('uses the configured player with the rate filled in', () => {
    const { spawn, procs } = fakeSpawn();
    const sink = playerSink(
      { player: ['aplay', '-r', '{rate}'], leadMs: 50 },
      { spawn, log: () => {} }
    );
    sink.play(pcm(10, 16000), 16000);
    expect([procs[0].cmd, ...procs[0].args]).toEqual(['aplay', '-r', '16000']);
    sink.stop();
  });

  it('kills the player on stop and ignores audio after it', async () => {
    const { spawn, procs } = fakeSpawn();
    const sink = playerSink({ player: null, leadMs: 0 }, { spawn, log: () => {} });
    sink.play(pcm(10), 8000);
    sink.stop();
    expect(procs[0].kill).toHaveBeenCalledOnce();
    sink.play(pcm(10), 8000);
    expect(procs).toHaveLength(1);
    await sink.finish();
  });

  it('finishes at once when nothing was played', async () => {
    const { spawn } = fakeSpawn();
    const sink = playerSink({ player: null, leadMs: 0 }, { spawn, log: () => {} });
    await sink.finish();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('reports a nonzero player exit to the caller', async () => {
    const { spawn, procs } = fakeSpawn();
    const sink = playerSink({ leadMs: 0 }, { spawn, log: vi.fn() });
    sink.play(pcm(10), 8000);
    procs[0].emit('close', 1);
    await expect(sink.finish()).rejects.toThrow(/player/);
  });

  it('logs player errors', () => {
    const { spawn, procs } = fakeSpawn();
    const log = vi.fn();
    const sink = playerSink({ player: null, leadMs: 0 }, { spawn, log });
    sink.play(pcm(10), 8000);
    procs[0].emit('error', new Error('ENOENT ffplay'));
    procs[0].stdin.emit('error', new Error('EPIPE'));
    expect(log.mock.calls.map((c) => c[0])).toEqual([
      'player: ENOENT ffplay',
      'player input: EPIPE',
    ]);
    sink.stop();
  });
});

/** A fake app: collects the audio stream and the chunk events. @param {{ audioStatus?: number, failAudio?: boolean }} [opts] */
function fakeApp(opts = {}) {
  /** @type {any[]} */
  const chunks = [];
  /** @type {any[]} */
  const audio = [];
  const request = vi.fn(async (/** @type {any} */ o) => {
    if (o.path === '/v1/chunk') {
      chunks.push(o.json);
      return { status: 200, json: { ok: true } };
    }
    const entry = { path: o.path, bytes: 0, aborted: false };
    audio.push(entry);
    o.signal.addEventListener('abort', () => (entry.aborted = true));
    if (opts.failAudio) throw new Error('E-chan is not running');
    for await (const part of o.stream) entry.bytes += part.length;
    return {
      status: opts.audioStatus ?? 200,
      json: opts.audioStatus ? { error: 'busy' } : { ok: true },
    };
  });
  return { request: /** @type {any} */ (request), chunks, audio };
}

/** A fallback sink that records what it gets. */
function recorder() {
  return { play: vi.fn(), line: vi.fn(), finish: vi.fn(async () => {}), stop: vi.fn() };
}

describe('appSink', () => {
  test('rejects an invalid sample rate before allocating the avatar lead', () => {
    const app = fakeApp();
    const sink = appSink({
      socketPath: '/s',
      log: () => {},
      fallback: recorder,
      request: app.request,
      leadMs: 400,
    });
    expect(() => sink.play(Buffer.alloc(16), 96001)).toThrow(/rate/i);
    expect(app.audio).toHaveLength(0);
  });

  test('preserves a six-second output lead for slow devices', async () => {
    const app = fakeApp();
    const sink = appSink({
      socketPath: '/s',
      log: () => {},
      fallback: recorder,
      request: app.request,
      leadMs: 6000,
    });
    sink.line?.('slow output');
    sink.play(pcm(10, 24000), 24000);
    await sink.finish();
    expect(app.chunks[0].offset).toBe(144000);
  });

  test('warms up avatar audio once and keeps each cue aligned with its PCM', async () => {
    const app = fakeApp();
    const sink = appSink({
      socketPath: '/s',
      log: () => {},
      fallback: recorder,
      request: app.request,
      leadMs: 400,
    });
    sink.line?.('first');
    sink.play(pcm(100).fill(1), 8000);
    sink.line?.('second');
    sink.play(pcm(50).fill(2), 8000);
    await sink.finish();
    expect(app.chunks.map((c) => c.offset)).toEqual([3200, 4000]);
    expect(app.audio[0].bytes).toBe(pcm(550).length);
  });

  test('leaves the lead to the fallback player after a refused or unread stream', async () => {
    for (const opts of [{ failAudio: true }, { audioStatus: 409 }]) {
      const backup = recorder();
      const sink = appSink({
        socketPath: '/s',
        log: () => {},
        fallback: () => backup,
        request: fakeApp(opts).request,
        leadMs: 400,
      });
      const audio = pcm(2000, 96000).fill(7);
      sink.play(audio, 96000);
      await sink.finish();
      expect(backup.play).toHaveBeenCalledExactlyOnceWith(audio, 96000);
    }
  });

  it('streams the audio and times each line to the sample its take starts at', async () => {
    const app = fakeApp();
    const sink = appSink({
      socketPath: '/s',
      log: () => {},
      fallback: recorder,
      request: app.request,
    });
    sink.line?.('[優しく]えらいね。');
    sink.play(pcm(100), 8000);
    sink.play(pcm(50), 8000); // the gap after the line
    sink.line?.('次は？');
    sink.play(pcm(100), 8000);
    await sink.finish();
    expect(app.audio).toHaveLength(1);
    expect(app.audio[0].path).toMatch(/^\/v1\/audio\?rate=8000&generation=echan-\d+-\d+$/);
    expect(app.audio[0].bytes).toBe(pcm(250).length);
    const generation = new URLSearchParams(app.audio[0].path.split('?')[1]).get('generation');
    expect(app.chunks).toEqual([
      { generation, offset: 0, text: '[優しく]えらいね。' },
      { generation, offset: 1200, text: '次は？' },
    ]);
  });

  it('passes an explicit cue override in the chunk, and null suppresses the tag cue', async () => {
    const app = fakeApp();
    const sink = appSink({
      socketPath: '/s',
      log: () => {},
      fallback: recorder,
      request: app.request,
    });
    sink.line?.('[囁き]しーっ。', 'pat');
    sink.play(pcm(50), 8000);
    sink.line?.('[囁き]ねぇ。', null);
    sink.play(pcm(50), 8000);
    sink.line?.('[囁き]ほら。');
    sink.play(pcm(50), 8000);
    await sink.finish();
    expect(app.chunks[0]).toMatchObject({ text: '[囁き]しーっ。', cue: 'pat' });
    expect(app.chunks[1]).toMatchObject({ text: '[囁き]ねぇ。', cue: null });
    expect('cue' in app.chunks[2]).toBe(false);
  });

  it('gives the rest to the fallback when the app is gone', async () => {
    const app = fakeApp({ failAudio: true });
    const log = vi.fn();
    const backup = recorder();
    const sink = appSink({ socketPath: '/s', log, fallback: () => backup, request: app.request });
    sink.play(pcm(10), 8000);
    await new Promise((r) => setImmediate(r));
    sink.line?.('二つ目。');
    sink.play(pcm(10), 8000);
    expect(backup.line).toHaveBeenCalledWith('二つ目。');
    expect(backup.play).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith('app audio: E-chan is not running; the player takes over');
    await sink.finish();
    expect(backup.finish).toHaveBeenCalledOnce();
  });

  it('falls back on a refusal or a rate change', async () => {
    const refused = fakeApp({ audioStatus: 400 });
    const log = vi.fn();
    const backup = recorder();
    const sink = appSink({
      socketPath: '/s',
      log,
      fallback: () => backup,
      request: refused.request,
    });
    sink.play(pcm(10), 8000);
    await sink.finish();
    expect(log).toHaveBeenCalledWith('app audio: busy; the player takes over');
    expect(backup.play).toHaveBeenCalledTimes(1);
    expect(backup.play).toHaveBeenCalledWith(expect.any(Buffer), 8000);
    expect(backup.play.mock.calls[0][0].length).toBe(pcm(10).length);
    const app = fakeApp();
    const mixedBackup = recorder();
    const mixed = appSink({
      socketPath: '/s',
      log: () => {},
      fallback: () => mixedBackup,
      request: app.request,
    });
    mixed.play(pcm(10), 8000);
    mixed.play(pcm(10), 16000);
    expect(mixedBackup.play).toHaveBeenCalledWith(expect.any(Buffer), 16000);
    mixed.stop();
    expect(mixedBackup.stop).toHaveBeenCalledOnce();
  });

  it('reports a late refusal of the original stream after a rate change', async () => {
    const sink = appSink({
      socketPath: '/s',
      log: vi.fn(),
      fallback: recorder,
      request: fakeApp({ audioStatus: 400 }).request,
    });
    sink.play(pcm(10), 8000);
    sink.play(pcm(10, 16000), 16000);
    await expect(sink.finish()).rejects.toThrow('busy');
  });

  it('replays audio and reports the HTTP status when a refusal has no JSON error', async () => {
    let consumed = 0;
    const request = vi.fn(async (/** @type {any} */ o) => {
      if (o.path === '/v1/chunk') return { status: 200, json: { ok: true } };
      for await (const part of o.stream) consumed += part.length;
      return { status: 401 };
    });
    const log = vi.fn();
    const backup = recorder();
    const sink = appSink({
      socketPath: '/s',
      log,
      fallback: () => backup,
      request: /** @type {any} */ (request),
    });
    sink.play(pcm(10), 8000);
    await sink.finish();
    expect(log).toHaveBeenCalledWith('app audio: HTTP 401; the player takes over');
    expect(consumed).toBe(pcm(10).length);
    expect(backup.play).toHaveBeenCalledWith(expect.any(Buffer), 8000);
  });

  it('logs a non-Error audio failure and hands the unread audio to the fallback', async () => {
    const request = vi.fn(() => Promise.reject('socket closed'));
    const log = vi.fn();
    const backup = recorder();
    const sink = appSink({
      socketPath: '/s',
      log,
      fallback: () => backup,
      request: /** @type {any} */ (request),
    });
    sink.play(pcm(10), 8000);
    await sink.finish();
    expect(log).toHaveBeenCalledWith('app audio: socket closed; the player takes over');
    expect(backup.play).toHaveBeenCalledWith(expect.any(Buffer), 8000);
  });

  it('does not replay from the start when the app had already started playing', async () => {
    let consumed = 0;
    const request = vi.fn(async (/** @type {any} */ o) => {
      if (o.path === '/v1/chunk') return { status: 200, json: { ok: true } };
      for await (const part of o.stream) consumed += part.length;
      return {
        status: 500,
        json: { error: 'renderer never confirmed playback', audioStarted: true },
      };
    });
    const log = vi.fn();
    const backup = recorder();
    const sink = appSink({
      socketPath: '/s',
      log,
      fallback: () => backup,
      request: /** @type {any} */ (request),
    });
    sink.play(pcm(10), 8000);
    await expect(sink.finish()).rejects.toThrow('renderer never confirmed playback');
    expect(consumed).toBe(pcm(10).length);
    expect(log).toHaveBeenCalledWith(
      'app audio: renderer never confirmed playback; the player takes over'
    );
    expect(backup.play).not.toHaveBeenCalled();
  });

  it('aborts the stream on stop and ignores audio after it', async () => {
    const app = fakeApp();
    const sink = appSink({
      socketPath: '/s',
      log: () => {},
      fallback: recorder,
      request: app.request,
    });
    sink.play(pcm(10), 8000);
    sink.stop();
    expect(app.audio[0].aborted).toBe(true);
    sink.play(pcm(10), 8000);
    await sink.finish();
    expect(app.audio).toHaveLength(1);
  });

  it('finishes at once when nothing was played', async () => {
    const app = fakeApp();
    const sink = appSink({
      socketPath: '/s',
      log: () => {},
      fallback: recorder,
      request: app.request,
    });
    await sink.finish();
    expect(app.request).not.toHaveBeenCalled();
  });
});
