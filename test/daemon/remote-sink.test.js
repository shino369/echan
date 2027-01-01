import { describe, expect, test, vi } from 'vitest';
import { remoteSink, teeSink } from '../../src/daemon/sinks.js';

/** @param {number} ms @param {number} [rate] */
const pcm = (ms, rate = 8000) => Buffer.alloc(Math.round((rate * ms) / 1000) * 2);

function recorder() {
  return { play: vi.fn(), line: vi.fn(), finish: vi.fn(async () => {}), stop: vi.fn() };
}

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
  test('delivers begin, sample-aligned lines, audio chunks, and end in order', async () => {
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

  test('omits caption text when captions=false while preserving offset, leading voice tag, and cue (r1-4)', async () => {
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

  test('starts a new remote generation on sample rate change without local fallback', async () => {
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

  test('triggers onDrop once and fails cleanly without local fallback on init or write error', async () => {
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
    expect(transport.cancel).toHaveBeenCalledOnce();
    expect(transport.cancel).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 's1', routeGen: 7 })
    );
    // Further writes after drop are ignored cleanly.
    sink.play(pcm(50), 8000);
    expect(transport.audio).toHaveBeenCalledOnce();
  });

  test.each([false, true])(
    'stop waits for an in-flight begin to settle (reject=%s)',
    async (reject) => {
      const opening = Promise.withResolvers();
      const { transport } = fakeRemote();
      transport.begin.mockImplementationOnce(async () => {
        await opening.promise;
      });
      const sink = remoteSink({ transport, sessionId: 's1', routeGen: 8, log: vi.fn() });
      sink.play(pcm(50), 8000);
      await vi.waitFor(() => expect(transport.begin).toHaveBeenCalledOnce());
      sink.stop();
      sink.stop();
      await new Promise((resolve) => setImmediate(resolve));
      const early = transport.cancel.mock.calls.length;
      if (reject) opening.reject(new Error('unknown begin outcome'));
      else opening.resolve(undefined);
      await vi.waitFor(() => expect(transport.cancel).toHaveBeenCalledOnce());
      expect(early).toBe(0);
      expect(transport.cancel).toHaveBeenCalledWith({
        generation: transport.begin.mock.calls[0][0].generation,
        routeGen: 8,
        sessionId: 's1',
      });
      expect(transport.audio).not.toHaveBeenCalled();
      expect(transport.end).not.toHaveBeenCalled();
    }
  );

  test('cancels an active remote stream on stop, skips cancel if never begun (r1-10), and ignores later audio', async () => {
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

  test('finishes immediately when nothing was played', async () => {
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
  test('fans out line, play, finish, and stop to both local and remote sinks from one synthesis', async () => {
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

  test('isolates remote throw or finish rejection so local playback finishes unaffected', async () => {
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

  test('isolates async remote finish failure while local completes', async () => {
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

  test('delegates cleanly when remote is null and isolates remote.line errors', async () => {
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
