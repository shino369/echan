import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { appSink, playerSink, remoteSink, teeSink } from '../../src/daemon/sinks.js';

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

/** Fake remote transport that records every ordered call and can inject failures. */
function fakeRemote(over = {}) {
  /** @type {Array<[string, any]>} */
  const calls = [];
  const transport = {
    begin: vi.fn(async (m) => {
      calls.push(['begin', m]);
    }),
    line: vi.fn(async (m) => {
      calls.push(['line', m]);
    }),
    audio: vi.fn(async (m) => {
      calls.push(['audio', { ...m, bytes: m.pcm.length }]);
    }),
    end: vi.fn(async (m) => {
      calls.push(['end', m]);
    }),
    cancel: vi.fn(async (m) => {
      calls.push(['cancel', m]);
    }),
    ...over,
  };
  return { transport, calls };
}

describe('remoteSink', () => {
  it('delivers begin, sample-aligned lines, audio chunks, and end in order', async () => {
    const { transport, calls } = fakeRemote();
    const sink = remoteSink({
      transport,
      sessionId: 's1',
      routeGen: 4,
      captions: true,
      log: vi.fn(),
    });
    sink.line?.('[優しく]できたよ。', 'smile');
    sink.play(pcm(100), 8000);
    sink.play(pcm(50), 8000);
    sink.line?.('つぎいくよ。');
    sink.play(pcm(100), 8000);
    await sink.finish();

    expect(calls.map(([op]) => op)).toEqual([
      'begin',
      'line',
      'audio',
      'audio',
      'line',
      'audio',
      'end',
    ]);
    const gen = calls[0][1].generation;
    expect(calls[0][1]).toMatchObject({ routeGen: 4, sessionId: 's1', rate: 8000 });
    expect(calls[1][1]).toEqual({
      generation: gen,
      routeGen: 4,
      sessionId: 's1',
      offset: 0,
      text: '[優しく]できたよ。',
      tag: '[優しく]',
      cue: 'smile',
    });
    expect(calls[4][1]).toEqual({
      generation: gen,
      routeGen: 4,
      sessionId: 's1',
      offset: 1200,
      text: 'つぎいくよ。',
    });
    expect(calls[6][1]).toEqual({
      generation: gen,
      routeGen: 4,
      sessionId: 's1',
      totalSamples: 2000,
    });
  });

  it('omits caption text when captions=false while preserving offset, leading voice tag, and cue (r1-4)', async () => {
    const { transport, calls } = fakeRemote();
    const sink = remoteSink({
      transport,
      sessionId: 's1',
      routeGen: 5,
      captions: false,
      log: vi.fn(),
    });
    sink.line?.('[優しく]ヒミツのテキスト');
    sink.play(pcm(50), 8000);
    sink.line?.('[囁き]さらにヒミツ', 'whisper');
    sink.play(pcm(50), 8000);
    await sink.finish();
    expect(calls[1][1]).toMatchObject({ offset: 0, text: null, tag: '[優しく]' });
    expect(calls[3][1]).toMatchObject({
      offset: 400,
      text: null,
      tag: '[囁き]',
      cue: 'whisper',
    });
  });

  it('starts a new remote generation on sample rate change without local fallback', async () => {
    const { transport, calls } = fakeRemote();
    const onDrop = vi.fn();
    const sink = remoteSink({
      transport,
      sessionId: 's2',
      routeGen: 6,
      captions: true,
      log: vi.fn(),
      onDrop,
    });
    sink.line?.('最初は8k');
    sink.play(pcm(50, 8000), 8000);
    sink.line?.('次は16k');
    sink.play(pcm(50, 16000), 16000);
    await sink.finish();

    expect(onDrop).not.toHaveBeenCalled();
    expect(calls.map(([op]) => op)).toEqual([
      'begin',
      'line',
      'audio',
      'end',
      'begin',
      'line',
      'audio',
      'end',
    ]);
    const gen1 = calls[0][1].generation;
    const gen2 = calls[4][1].generation;
    expect(gen2).not.toBe(gen1);
    expect(calls[4][1].rate).toBe(16000);
    expect(calls[5][1]).toMatchObject({ generation: gen2, offset: 0, text: '次は16k' });
  });

  it('triggers onDrop once and fails cleanly without local fallback on init or write error', async () => {
    const onDrop = vi.fn();
    const log = vi.fn();
    const { transport } = fakeRemote({
      audio: vi.fn(async () => {
        throw new Error('socket disconnected');
      }),
    });
    const sink = remoteSink({
      transport,
      sessionId: 's1',
      routeGen: 7,
      captions: true,
      log,
      onDrop,
    });
    sink.play(pcm(50), 8000);
    await expect(sink.finish()).rejects.toThrow('socket disconnected');
    expect(onDrop).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith('remote audio: socket disconnected');
    // Further writes after drop are ignored cleanly.
    sink.play(pcm(50), 8000);
    expect(transport.audio).toHaveBeenCalledOnce();
  });

  it('cancels an active remote stream on stop, skips cancel if never begun (r1-10), and ignores later audio', async () => {
    const { transport, calls } = fakeRemote();
    const sink = remoteSink({
      transport,
      sessionId: 's1',
      routeGen: 8,
      captions: true,
      log: vi.fn(),
    });
    sink.play(pcm(50), 8000);
    await new Promise((r) => setTimeout(r, 0));
    sink.stop();
    sink.stop();
    sink.play(pcm(50), 8000);
    await sink.finish();
    expect(calls.filter(([op]) => op === 'cancel')).toHaveLength(1);
    expect(calls.some(([op]) => op === 'end')).toBe(false);

    // Synchronous play + stop before begin runs must not emit cancel for an un-begun stream.
    const { transport: unbegun, calls: unbegunCalls } = fakeRemote();
    const sUnbegun = remoteSink({
      transport: unbegun,
      sessionId: 's1',
      routeGen: 8,
      log: vi.fn(),
    });
    sUnbegun.play(pcm(50), 8000);
    sUnbegun.stop();
    await sUnbegun.finish();
    expect(unbegunCalls).toEqual([]);

    // r2-3: stop() during a pending rate-change rollover cancels the already-begun stream (gen1).
    /** @type {() => void} */
    let releaseAudio = () => {};
    const holdAudio = new Promise((r) => (releaseAudio = () => r(undefined)));
    const { transport: rollover, calls: rolloverCalls } = fakeRemote({
      audio: vi.fn(async (m) => {
        rolloverCalls.push(['audio', m]);
        await holdAudio;
      }),
    });
    const sRoll = remoteSink({ transport: rollover, sessionId: 's1', routeGen: 8, log: vi.fn() });
    sRoll.play(pcm(50, 8000), 8000);
    await new Promise((r) => setTimeout(r, 0));
    const gen1 = rolloverCalls[0][1].generation;
    // Queue a rate-change rollover while gen1's audio is still in flight, then stop().
    sRoll.play(pcm(50, 16000), 16000);
    sRoll.stop();
    releaseAudio();
    await sRoll.finish();
    expect(rolloverCalls.filter(([op]) => op === 'cancel').map(([, m]) => m.generation)).toEqual([
      gen1,
    ]);

    const { transport: strErr } = fakeRemote({
      begin: vi.fn(async () => {
        throw 'raw string failure';
      }),
    });
    const log = vi.fn();
    const s2 = remoteSink({ transport: strErr, sessionId: 's1', routeGen: 8, log });
    s2.play(pcm(50), 8000);
    await expect(s2.finish()).rejects.toThrow('raw string failure');
    expect(log).toHaveBeenCalledWith('remote audio: raw string failure');
  });

  it('finishes immediately when nothing was played', async () => {
    const { transport, calls } = fakeRemote();
    const sink = remoteSink({
      transport,
      sessionId: 's1',
      routeGen: 9,
      captions: true,
      log: vi.fn(),
    });
    await sink.finish();
    expect(calls).toEqual([]);
  });
});

describe('teeSink', () => {
  it('fans out line, play, finish, and stop to both local and remote sinks from one synthesis', async () => {
    const local = recorder();
    const remote = recorder();
    const sink = teeSink(local, remote, { log: vi.fn() });
    const chunk = pcm(50);
    sink.line?.('一緒だよ。', 'gentle');
    sink.play(chunk, 24000);
    await sink.finish();
    expect(local.line).toHaveBeenCalledWith('一緒だよ。', 'gentle');
    expect(remote.line).toHaveBeenCalledWith('一緒だよ。', 'gentle');
    expect(local.play).toHaveBeenCalledWith(chunk, 24000);
    expect(remote.play).toHaveBeenCalledWith(chunk, 24000);
    expect(local.finish).toHaveBeenCalledOnce();
    expect(remote.finish).toHaveBeenCalledOnce();
    sink.stop();
    expect(local.stop).toHaveBeenCalledOnce();
    expect(remote.stop).toHaveBeenCalledOnce();
  });

  it('isolates remote throw or finish rejection so local playback finishes unaffected', async () => {
    const local = recorder();
    const log = vi.fn();
    const remote = {
      line: vi.fn(),
      play: vi.fn(() => {
        throw new Error('slow remote overflow');
      }),
      finish: vi.fn(async () => {
        throw new Error('remote closed');
      }),
      stop: vi.fn(),
    };
    const sink = teeSink(local, remote, { log });
    sink.play(pcm(50), 24000);
    sink.play(pcm(50), 24000);
    await expect(sink.finish()).resolves.toBeUndefined();
    expect(local.play).toHaveBeenCalledTimes(2);
    expect(local.finish).toHaveBeenCalledOnce();
    expect(remote.play).toHaveBeenCalledOnce();
    expect(remote.stop).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith('both remote: slow remote overflow');
  });

  it('isolates async remote finish failure while local completes', async () => {
    const local = recorder();
    const log = vi.fn();
    const remote = {
      line: vi.fn(),
      play: vi.fn(),
      finish: vi.fn(async () => {
        throw new Error('network dropped');
      }),
      stop: vi.fn(),
    };
    const sink = teeSink(local, remote, { log });
    sink.play(pcm(50), 24000);
    await expect(sink.finish()).resolves.toBeUndefined();
    expect(local.finish).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith('both remote: network dropped');
  });

  it('delegates cleanly when remote is null and isolates remote.line errors', async () => {
    const localOnly = recorder();
    const solo = teeSink(localOnly, null, { log: vi.fn() });
    solo.line?.('PCだけだよ。');
    solo.play(pcm(50), 24000);
    await solo.finish();
    solo.stop();
    expect(localOnly.play).toHaveBeenCalledOnce();

    const local = recorder();
    const log = vi.fn();
    const badLine = {
      line: vi.fn(() => {
        throw new Error('bad line');
      }),
      play: vi.fn(),
      finish: vi.fn(async () => {}),
      stop: vi.fn(() => {
        throw new Error('stop error');
      }),
    };
    const sink = teeSink(local, badLine, { log });
    sink.line?.('テスト');
    sink.play(pcm(50), 24000);
    await sink.finish();
    sink.stop();
    expect(local.play).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith('both remote: bad line');
  });
});
