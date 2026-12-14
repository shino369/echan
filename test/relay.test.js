import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { MotionError } from '../src/shared/motions.js';
import { relayAudio } from '../src/main/relay.js';

/** A request-like stream with a socket that can close. */
function incoming() {
  const stream = /** @type {PassThrough & { socket: EventEmitter }} */ (
    Object.assign(new PassThrough(), { socket: new EventEmitter() })
  );
  return stream;
}

function recorder() {
  /** @type {any[]} */
  const sent = [];
  /** @type {{ id: number, timeoutMs: number }[]} */
  const waits = [];
  return {
    sent,
    waits,
    send: (/** @type {any} */ msg) => sent.push(msg),
    waitEnd: async (/** @type {number} */ id, /** @type {number} */ timeoutMs) => {
      waits.push({ id, timeoutMs });
    },
  };
}

describe('relayAudio', () => {
  it('forwards start, data, and end, then waits for playback', async () => {
    const r = recorder();
    const stream = incoming();
    const done = relayAudio(stream, new URLSearchParams('rate=8000'), r);
    stream.write(Buffer.from([1, 2, 3, 4]));
    stream.end(Buffer.from([5, 6]));
    const result = await done;
    expect(r.sent[0]).toEqual({ type: 'start', id: r.sent[0].id, rate: 8000, generation: null });
    const bytes = r.sent.filter((m) => m.type === 'data').flatMap((m) => [...m.bytes]);
    expect(bytes).toEqual([1, 2, 3, 4, 5, 6]);
    expect(r.sent.some((m) => m.type === 'abort')).toBe(false);
    expect(r.waits).toEqual([{ id: r.sent[0].id, timeoutMs: 1 + 10000 }]);
    expect(result).toEqual({ ok: true, seconds: 6 / 16000 });
  });

  it('passes the kyoten-voice generation and refuses a malformed one', async () => {
    const r = recorder();
    const stream = incoming();
    const done = relayAudio(stream, new URLSearchParams('rate=8000&generation=42'), r);
    stream.end();
    await done;
    expect(r.sent[0].generation).toBe('42');
    const bad = incoming();
    bad.end();
    await expect(
      relayAudio(bad, new URLSearchParams('rate=8000&generation=a/b'), r)
    ).rejects.toThrow(/generation/);
  });

  it('gives each stream a new id', async () => {
    const r = recorder();
    for (let i = 0; i < 2; i++) {
      const stream = incoming();
      const done = relayAudio(stream, new URLSearchParams('rate=8000'), r);
      stream.end();
      await done;
    }
    const ids = r.sent.filter((m) => m.type === 'start').map((m) => m.id);
    expect(ids[1]).toBeGreaterThan(ids[0]);
  });

  for (const rate of ['', 'abc', '7999', '96001', '44100.5']) {
    it(`refuses rate=${rate || '(none)'}`, async () => {
      const r = recorder();
      const stream = incoming();
      stream.end(Buffer.from([1, 2]));
      const error = await relayAudio(stream, new URLSearchParams(`rate=${rate}`), r).catch(
        (/** @type {any} */ e) => e
      );
      expect(error).toBeInstanceOf(MotionError);
      expect(error.fix).toMatch(/rate=44100/);
      expect(error.audioStarted).toBeUndefined();
      expect(r.sent).toEqual([]);
    });
  }

  it('aborts when the client goes away mid-stream', async () => {
    const r = recorder();
    const stream = incoming();
    const done = relayAudio(stream, new URLSearchParams('rate=8000'), r);
    stream.write(Buffer.from([1, 2]));
    await new Promise((resolve) => setImmediate(resolve));
    stream.socket.emit('close');
    stream.destroy(new Error('aborted'));
    const error = await done.catch((/** @type {any} */ e) => e);
    expect(error.message).toBe('aborted');
    expect(error.audioStarted).toBe(true);
    expect(r.sent.filter((m) => m.type === 'abort')).toHaveLength(1);
  });

  it('aborts when the client goes away while the tail is playing', async () => {
    const r = recorder();
    const stream = incoming();
    let release = () => {};
    r.waitEnd = async () => {
      stream.socket.emit('close');
      await new Promise((resolve) => (release = () => resolve(undefined)));
    };
    const done = relayAudio(stream, new URLSearchParams('rate=8000'), r);
    stream.end(Buffer.from([1, 2]));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(r.sent.at(-1).type).toBe('abort');
    release();
    await done;
    expect(r.sent.filter((m) => m.type === 'abort')).toHaveLength(1);
  });

  it('stops a stream longer than the limit', async () => {
    const r = recorder();
    const stream = incoming();
    const done = relayAudio(stream, new URLSearchParams('rate=8000'), { ...r, maxSeconds: 0.001 });
    stream.write(Buffer.alloc(32));
    const error = await done.catch((/** @type {any} */ e) => e);
    expect(error).toBeInstanceOf(MotionError);
    expect(error.message).toMatch(/longer than/);
    expect(error.audioStarted).toBe(true);
    expect(r.sent.at(-1).type).toBe('abort');
  });
});
