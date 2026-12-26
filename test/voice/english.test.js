import { describe, test, expect, vi, afterEach } from 'vitest';
import { loadConfig } from '../../src/voice/config.js';
import { toSpeech } from '../../src/voice/speech.js';
import { sayLine, speakJob, heardAll } from '../../src/voice/say.js';
import { selectProgress } from '../../src/voice/hook.js';
import { bubbleLines } from '../../src/daemon/avatar.js';
import * as workers from '../../src/voice/english.js';

const config = (english = true) =>
  loadConfig('test.json', {
    read: () =>
      JSON.stringify({ tts: { english, gapMs: 0, fadeMs: 0, jev: false }, progress: true }),
  });
const line =
  'Oh, you fixed it already? Let me see. Nice work. All the tests passed, even the one that kept failing yesterday.';
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('opt-in English', () => {
  test('keeps Japanese defaults and mixed technical replies unchanged', () => {
    expect(toSpeech(line, config(false))).toEqual([]);
    const ja = 'テストが通ったよ。Run this now. PRも出すね。';
    expect(toSpeech(ja, config())).toEqual(toSpeech(ja, config(false)));
    expect(toSpeech('你好世界', config())).toEqual(toSpeech('你好世界', config(false)));
    expect(toSpeech('1234', config())).toEqual([]);
  });
  test('packs English at word boundaries and preserves spaces while protecting secrets', () => {
    expect(toSpeech(line, config())).toEqual([line]);
    expect(toSpeech("I'll check. We'll see.", config())).toEqual(["I'll check. We'll see."]);
    expect(sayLine("[whisper] I'll be here.", config())).toMatchObject({
      requests: ["I'll be here."],
    });
    expect(toSpeech('One sentence. Another sentence.', { ...config(), maxChars: 14 })).toEqual([
      'One sentence.',
    ]);
    expect(toSpeech('My cat is sleeping. My token is here.', config()).join(' ')).toContain(
      'My cat'
    );
    expect(
      toSpeech(
        'Hello. token=superprivatevalue123\n```js\nfoo()\n```\nhttps://example.com',
        config()
      ).join(' ')
    ).not.toMatch(/superprivate|foo|example/);
    expect(toSpeech('`main`', config())).toEqual([]);
    expect(toSpeech('Hello. '.repeat(90), config()).every((r) => r.length <= 140)).toBe(true);
    expect(
      toSpeech('word '.repeat(100), { ...config(), maxChars: 80 }).join(' ').length
    ).toBeLessThanOrEqual(80);
  });
  test('also handles progress and dialogue without Japanese rewrites', async () => {
    const picked = selectProgress(
      { harness: 'dsh', event: 'post_tool', raw: { last_assistant_message: line } },
      config(),
      { isPlaying: () => false, readState: () => ({}) }
    );
    expect(picked).toMatchObject({ ok: true, requests: [line] });
    const parts = vi.fn();
    const lines = await bubbleLines(line.repeat(3), config(), {
      parts,
      harness: 'codex',
      log: vi.fn(),
    });
    expect(lines.length).toBeGreaterThan(0);
    expect(parts).not.toHaveBeenCalled();
  });
  test('maps manual whisper cues, preserves Japanese and rejects unsupported tags', () => {
    for (const tag of ['[whisper]', '[whispers]', '[囁き]']) {
      expect(sayLine(tag + ' Hey, Shino. Rest your head.', config())).toEqual({
        ok: true,
        tag: '[囁き]',
        requests: ['Hey, Shino. Rest your head.'],
      });
    }
    expect(sayLine('[gentle] Hey!', config())).toMatchObject({ ok: true, tag: '[優しく]' });
    expect(sayLine('[囁き]おやすみ。', config())).toEqual(
      sayLine('[囁き]おやすみ。', config(false))
    );
    expect(sayLine('[unknown] Hi', config()).ok).toBe(false);
    expect(sayLine('[whisper] token=superprivatevalue123', config()).ok).toBe(false);
  });
  test('English QA detects missing endings while accepting case and punctuation', () => {
    expect(heardAll('Hello there, my friend!', 'Hello there, my sister!', 0.65, true)).toBe(false);
    expect(heardAll('Hey, Shino!', 'hey shino.', 0.65, true)).toBe(true);
  });
  test.each([false, true])(
    'routes to English worker with English ASR, whisper=%s',
    async (whisper) => {
      const synth = vi
        .spyOn(workers, 'englishTake')
        .mockResolvedValue({ pcm: Buffer.alloc(8 * 48000 * 2), rate: 48000 });
      const fetch = vi.fn(async () => Response.json({ text: line }));
      vi.stubGlobal('fetch', fetch);
      const play = vi.fn();
      await speakJob(
        {
          requests: [line],
          reply: line,
          harness: 'codex',
          ...(whisper ? { tags: ['[囁き]'] } : {}),
        },
        config(),
        { play, isAlive: () => true, log: vi.fn() }
      );
      expect(synth).toHaveBeenCalledTimes(1);
      expect(synth).toHaveBeenCalledWith(
        expect.anything(),
        line,
        whisper,
        undefined,
        expect.any(Function)
      );
      expect(play).toHaveBeenCalledOnce();
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining('/transcriptions'),
        expect.objectContaining({ body: expect.any(FormData) })
      );
      expect(/** @type {any} */ (fetch.mock.calls)[0][1].body.get('language')).toBe('en');
    }
  );
});
