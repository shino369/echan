import { describe, expect, test } from 'vitest';
import {
  AUDIO_HEADER_BYTES,
  chunkPcm,
  decodeAudioFrame,
  encodeAudioFrame,
  MAX_AUDIO_PAYLOAD_BYTES,
  MAX_CONTROL_BYTES,
  parseClientMessage,
  PROTOCOL_VERSION,
} from '../../companion/bridge/protocol.js';

describe('companion protocol codec (2a)', () => {
  test('session names need a binding and a short single line without direction overrides', () => {
    const cmd = {
      v: 1,
      type: 'session.name',
      sessionId: 's3',
      muteId: 'f'.repeat(32),
      name: 'Test',
    };
    const parse = (/** @type {Record<string,unknown>} */ more) =>
      parseClientMessage(JSON.stringify({ ...cmd, ...more }));
    for (const name of ['Tech', '工作', '旅行', '']) expect(parse({ name }).ok).toBe(true);
    for (const patch of [
      { name: 5 },
      { name: 'x'.repeat(33) },
      { name: 'a\nb' },
      { name: 'xx\u202eerr' },
      { sessionId: 'agy:raw' },
      { muteId: null },
    ])
      expect(parse(patch).ok).toBe(false);
  });

  test('ordered playback is opt-in and releases only a concrete audio stream', () => {
    const parse = (/** @type {object} */ fields) =>
      parseClientMessage(JSON.stringify({ v: 1, ...fields }));
    const hello = { type: 'hello', codecs: ['pcm_s16le'], orderedPlayback: true };
    expect(parse(hello)).toEqual({ ok: true, message: { v: 1, ...hello } });
    expect(parse({ ...hello, orderedPlayback: 'true' }).ok).toBe(false);
    const report = { type: 'speech.progress', routeGen: 0, streamId: 1, samples: 8000 };
    expect(parse(report)).toEqual({ ok: true, message: { v: 1, ...report } });
    for (const samples of [-1, 1.2, '5', Number.MAX_SAFE_INTEGER + 1, undefined])
      expect(parse({ ...report, samples }).ok).toBe(false);
    const release = { type: 'speech.release', routeGen: 0, streamId: 0xffffffff };
    expect(parse(release)).toEqual({ ok: true, message: { v: 1, ...release } });
    for (const invalid of [
      { routeGen: -1 },
      { routeGen: 1.4 },
      { routeGen: 0x100000000 },
      { streamId: 0 },
      { streamId: 0x100000000 },
      { streamId: '1' },
    ])
      expect(parse({ ...release, ...invalid }).ok).toBe(false);
  });

  test('only accepts explicit mute states for a bound opaque session', () => {
    const command = {
      v: 1,
      type: 'session.mute',
      sessionId: 's7',
      muteId: 'a'.repeat(32),
      muted: true,
      requestId: '1',
    };
    const parse = (/** @type {Record<string,unknown>} */ patch) =>
      parseClientMessage(JSON.stringify({ ...command, ...patch }));
    expect(parse({})).toEqual({ ok: true, message: command });
    expect(parse({ muted: false }).ok).toBe(true);
    for (const patch of [
      { muted: 1 },
      { muted: 'false' },
      { muted: undefined },
      { sessionId: 'codex:private' },
      { muteId: null },
      { muteId: 'x' },
    ])
      expect(parse(patch).ok).toBe(false);
  });

  test('encodes and decodes 12-byte big-endian binary audio frames cleanly', () => {
    const payload = Buffer.from([1, 2, 3, 4, 5, 6]);
    const frame = encodeAudioFrame({ routeGen: 12, streamId: 7, seq: 99, payload });
    expect(frame.length).toBe(AUDIO_HEADER_BYTES + payload.length);
    expect(frame.readUInt32BE(0)).toBe(12);
    expect(frame.readUInt32BE(4)).toBe(7);
    expect(frame.readUInt32BE(8)).toBe(99);

    const decoded = decodeAudioFrame(frame);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.frame.routeGen).toBe(12);
      expect(decoded.frame.streamId).toBe(7);
      expect(decoded.frame.seq).toBe(99);
      expect(decoded.frame.payload.equals(payload)).toBe(true);
    }
  });

  test('rejects short, oversized, or invalid binary audio frames (T10)', () => {
    expect(decodeAudioFrame(Buffer.alloc(11)).ok).toBe(false);
    expect(
      decodeAudioFrame(Buffer.alloc(AUDIO_HEADER_BYTES + MAX_AUDIO_PAYLOAD_BYTES + 1)).ok
    ).toBe(false);
    expect(() =>
      encodeAudioFrame({
        routeGen: -1,
        streamId: 1,
        seq: 0,
        payload: Buffer.alloc(4),
      })
    ).toThrow(/uint32/);
    expect(() =>
      encodeAudioFrame({
        routeGen: 1,
        streamId: 1,
        seq: 0,
        payload: Buffer.alloc(MAX_AUDIO_PAYLOAD_BYTES + 1),
      })
    ).toThrow(/payload/);
  });

  test('validates allowed client JSON messages and rejects unknown, oversized, or malformed ones (T10)', () => {
    expect(
      parseClientMessage(
        JSON.stringify({ v: PROTOCOL_VERSION, type: 'hello', codecs: ['pcm_s16le'] })
      )
    ).toEqual({
      ok: true,
      message: { v: 1, type: 'hello', codecs: ['pcm_s16le'] },
    });
    expect(
      parseClientMessage(
        JSON.stringify({ v: 1, type: 'hello', codecs: 'not-array', modelId: 'echan-v1' })
      )
    ).toEqual({
      ok: true,
      message: { v: 1, type: 'hello', codecs: ['pcm_s16le'], modelId: 'echan-v1' },
    });
    expect(
      parseClientMessage(JSON.stringify({ v: 1, type: 'inbox.list', sessionId: 's1' }))
    ).toEqual({
      ok: true,
      message: { v: 1, type: 'inbox.list', sessionId: 's1' },
    });
    expect(
      parseClientMessage(
        JSON.stringify({
          v: 1,
          type: 'route.request',
          route: 'phone',
          requestId: 'req-1',
        })
      ).ok
    ).toBe(true);
    expect(
      parseClientMessage(
        JSON.stringify({
          v: 1,
          type: 'subscribe',
          selectionMode: 'single',
          sessionId: 's1',
          captions: false,
        })
      ).ok
    ).toBe(true);
    expect(
      parseClientMessage(
        JSON.stringify({ v: 1, type: 'replay', itemId: 'item-1', requestId: 'r2' })
      ).ok
    ).toBe(true);
    expect(parseClientMessage(JSON.stringify({ v: 1, type: 'stop' })).ok).toBe(true);
    expect(parseClientMessage(JSON.stringify({ v: 1, type: 'played', itemId: 'item-1' })).ok).toBe(
      true
    );
    expect(parseClientMessage(JSON.stringify({ v: 1, type: 'inbox.list' })).ok).toBe(true);

    // Rejections
    expect(parseClientMessage('not-json').ok).toBe(false);
    expect(parseClientMessage('[]').ok).toBe(false);
    expect(parseClientMessage(JSON.stringify({ v: 2, type: 'stop' })).ok).toBe(false);
    expect(parseClientMessage(JSON.stringify({ v: 1, type: 'exec.shell' })).ok).toBe(false);
    expect(
      parseClientMessage(JSON.stringify({ v: 1, type: 'route.request', route: 'speaker' })).ok
    ).toBe(false);
    expect(
      parseClientMessage(
        JSON.stringify({ v: 1, type: 'subscribe', selectionMode: 'single', sessionId: '../etc' })
      ).ok
    ).toBe(false);
    expect(
      parseClientMessage(Buffer.from(JSON.stringify({ v: 1, type: 'stop', requestId: '!!bad' }))).ok
    ).toBe(false);
    expect(
      parseClientMessage(JSON.stringify({ v: 1, type: 'subscribe', selectionMode: 'weird' })).ok
    ).toBe(false);
    expect(
      parseClientMessage(JSON.stringify({ v: 1, type: 'subscribe', captions: 'yes' })).ok
    ).toBe(false);
    expect(parseClientMessage(JSON.stringify({ v: 1, type: 'played', itemId: '../bad' })).ok).toBe(
      false
    );
    expect(
      parseClientMessage(JSON.stringify({ v: 1, type: 'inbox.list', sessionId: 'bad' })).ok
    ).toBe(false);
    expect(parseClientMessage(' '.repeat(MAX_CONTROL_BYTES + 1)).ok).toBe(false);
  });

  test('chunks PCM buffers into sample-aligned pieces', () => {
    const pcm = Buffer.alloc(20_000);
    const chunks = chunkPcm(pcm, 8192);
    expect(chunks.map((c) => c.length)).toEqual([8192, 8192, 3616]);
    expect(chunkPcm(Buffer.alloc(0), 8192)).toEqual([]);
  });
});
