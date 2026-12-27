import { describe, test, expect, vi, afterEach } from 'vitest';
import { loadConfig } from '../../src/voice/config.js';
import { redactReply, toSpeech } from '../../src/voice/speech.js';
import { sayLine, speakJob, heardAll } from '../../src/voice/say.js';
import { handleStop, selectProgress } from '../../src/voice/hook.js';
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
  test.each([
    '`API_KEY:`',
    '`API_KEY` =',
    '**`API_KEY:`**',
    '<strong>password:</strong>',
    '<b>password</b>:',
    '<code>token:</code>',
    '<strong><code>password:</code></strong>',
    '<strong><code>password</code>:</strong>',
    '<strong> <code>password:</code> </strong>',
    '[token:](docs/foo\\(bar\\).md)',
    '[X-Auth-Token:](https://example.org)',
    '[`API_KEY`](docs) =',
    '<strong>"password":</strong>',
    '<span>password</span><span>:</span>',
    '[password:](docs/foo(bar).md)',
    '[API_KEY:](https://example.org/a(b(c)d))',
  ])('redacts %s before removing markup on every output', async (label) => {
    const text = 'Look. ' + label + ' testvalue Next.';
    const raw = { last_assistant_message: text };
    const start = vi.fn();
    await handleStop({ harness: 'dsh', event: 'stop', raw }, config(), {
      up: async () => true,
      start,
    });
    const picked = selectProgress({ harness: 'dsh', event: 'post_tool', raw }, config(), {
      isPlaying: () => false,
      readState: () => ({}),
    });
    expect(start).toHaveBeenCalledOnce();
    expect(picked.ok).toBe(true);
    if (!picked.ok) return;
    const manual = sayLine('[whisper] ' + text, config());
    expect(manual.ok).toBe(true);
    const bubble = await bubbleLines(picked.redacted, config(), {
      clean: picked.clean,
      harness: 'dsh',
      log: vi.fn(),
    });
    for (const result of [
      start.mock.calls[0][0],
      picked.requests,
      picked.redacted,
      manual,
      bubble,
    ]) {
      expect(JSON.stringify(result)).not.toContain('testvalue');
      expect(JSON.stringify(result)).toContain('Next.');
    }
  });
  test.each([
    'password: <span><span>foo</span>testvalue</span>',
    '<strong>"password":</strong> "testvalue"',
    '**password:** `testvalue!`',
  ])('keeps the warning after %s', (assignment) => {
    const text = 'Look. ' + assignment + ' Never deploy.';
    for (const out of [
      redactReply(text, true),
      toSpeech(text, config()),
      sayLine('[whisper] ' + text, config()),
    ]) {
      expect(JSON.stringify(out)).not.toContain('testvalue');
      expect(JSON.stringify(out)).toContain('Never deploy.');
    }
  });
  test('preserves both halves of bold headings and the safe text after inline code', () => {
    const ja = '**実行結果:** テストが通ったよ！';
    expect(toSpeech(ja, config())).toEqual(toSpeech(ja, config(false)));
    expect(toSpeech('**Quick update:** All tests passed!', config())).toEqual([
      'Quick update: All tests passed!',
    ]);
    const text = 'Done running `pnpm test`. **token:** 秘密の値 Everything passed!';
    expect(toSpeech(text, config()).join(' ')).toContain('Everything passed!');
    expect(toSpeech(text, config()).join(' ')).not.toContain('秘密');
  });
  test('also masks HTML-wrapped values before a mixed Japanese reply reaches the writer', async () => {
    const text =
      '日本語でテストします。'.repeat(12) +
      '<strong>password:</strong> <code>testvalue more</code> Next.';
    const reply = redactReply(text, true);
    expect(reply).not.toContain('testvalue');
    expect(reply).not.toContain('more');
    expect(reply).toContain('Next.');
    const parts = vi.fn(() => [Promise.resolve({ requests: ['確認しました。'], tags: [null] })]);
    const lines = await bubbleLines(reply, config(), { harness: 'codex', parts, log: vi.fn() });
    expect(parts).not.toHaveBeenCalled();
    expect(JSON.stringify(lines)).not.toContain('testvalue');
    await bubbleLines(reply, config(false), { harness: 'codex', parts, log: vi.fn() });
    expect(parts).toHaveBeenCalledOnce();
    expect(JSON.stringify(parts.mock.calls)).not.toContain('testvalue');
  });
  test.each([
    'API_KEY=testvalue',
    'password: testvalue',
    '**token:** testvalue',
    'password: testvalue, token: testvalue',
    'API_KEY=testvalue; password: testvalue.',
    '"password": "testvalue"',
  ])('skips a masked assignment alone %s', (text) => {
    expect(toSpeech(text, config())).toEqual([]);
    expect(sayLine('[whisper] ' + text, config()).ok).toBe(false);
  });
  test.each(['irodori-tts-v5-pdd2', 'irodori-tts-40', 'drama-3-ja'])(
    'selects whisper after cleaning Japanese link destinations on %s',
    (model) => {
      const cfg = loadConfig('stub', {
        read: () => JSON.stringify({ tts: { english: true, model } }),
      });
      for (const label of ['docs', 'Docs']) {
        expect(sayLine('[' + label + '](日本語.md "Read this") for details.', cfg)).toMatchObject({
          ok: true,
          tag: null,
          requests: [label + ' for details.'],
        });
        expect(sayLine('[' + label + '](./日本語.md) for details.', cfg)).toMatchObject({
          ok: true,
          tag: null,
          requests: [label + ' for details.'],
        });
      }
      for (const line of [
        'Please read [Docs](./日本語.md). **password:** testvalue',
        'See `docs/手順.md` for details.',
      ]) {
        const parsed = sayLine('[whisper] ' + line, cfg);
        expect(parsed).toMatchObject({ ok: true, tag: '[囁き]' });
        expect(JSON.stringify(parsed)).not.toMatch(/testvalue|whisper|手順|日本語/);
      }
    }
  );
  test('English checks normalize accents and titles without borrowing a missing sentence from later words', () => {
    expect(
      heardAll(
        'Wait. We cannot wait for the next release.',
        'We cannot wait for the next release.',
        0.65,
        true
      )
    ).toBe(false);
    expect(
      heardAll(
        'Wait. We cannot wait for the next release.',
        'Wait, we cannot wait for the next release.',
        0.65,
        true
      )
    ).toBe(true);
    expect(heardAll('See you at the café.', 'See you at the cafe.', 0.65, true)).toBe(true);
    expect(heardAll('Dr. Smith is here.', 'Doctor Smith is here.', 0.65, true)).toBe(true);
  });
  test.each(['irodori-tts-v5-pdd2', 'irodori-tts-v5', 'irodori-tts-40', 'drama-3-ja'])(
    'keeps scoped Japanese scripts on the existing %s route',
    (model) => {
      const base = loadConfig('test.json', { read: () => JSON.stringify({ tts: { model } }) });
      for (const text of [
        '[囁き][soft inhale]<slow>おやすみ。</slow>',
        '[囁き][soft inhale]<slow>(おやすみ。)</slow>',
        '[囁き][soft inhale]<slow>(3、2、1。)</slow>',
        '[soft inhale]<soft>しのくん。</soft>OK？',
        '[優しく]<soft>今日はね。</soft>Thank you!',
        '[囁き]<slow>3、2、1。</slow>',
      ]) {
        const actual = sayLine(
          text,
          loadConfig('stub', {
            read: () =>
              JSON.stringify({ tts: { english: true, language: 'ja', model: base.model } }),
          })
        );
        expect(actual).toEqual(sayLine(text, base));
        if (actual.ok) expect(actual.requests.length).toBeGreaterThan(0);
      }
    }
  );
  test.each(['irodori-tts-v5-pdd2', 'irodori-tts-40', 'drama-3-ja'])(
    'does not turn native stage directions into English on %s',
    (model) => {
      const base = loadConfig('stub', { read: () => JSON.stringify({ tts: { model } }) });
      for (const line of [
        '[囁き][soft inhale](おやすみ。)',
        '[囁き][soft inhale](3、2、1。)',
        '[囁き]<slow>[pause](おやすみ。): 3、2、1。</slow>',
      ]) {
        expect(
          sayLine(
            line,
            loadConfig('stub', {
              read: () =>
                JSON.stringify({ tts: { english: true, language: 'ja', model: base.model } }),
            })
          )
        ).toEqual(sayLine(line, base));
      }
    }
  );
  test('redacts assignments in mixed native lines without dropping dialogue or leaking to the writer', () => {
    const cfg = loadConfig('stub', {
      read: () => JSON.stringify({ tts: { english: true, model: 'irodori-tts-v5-pdd2' } }),
    });
    for (const label of [
      '`API_KEY:` testvalue',
      '**password:** testvalue',
      '<strong>password:</strong> testvalue',
      'password: <slow>testvalue</slow>',
    ]) {
      const text = '[soft inhale]日本語。' + label + ' Next.';
      const result = sayLine(text, cfg);
      expect(result).toMatchObject({ ok: true });
      expect(JSON.stringify(result)).toContain('日本語');
      expect(JSON.stringify(result)).not.toContain('testvalue');
      expect(redactReply(text, true)).not.toContain('testvalue');
    }
  });
  test('preserves the words inside a scoped English line', () => {
    expect(sayLine('[whisper]<slow>Close your eyes.</slow> Good night.', config())).toMatchObject({
      ok: true,
      tag: '[囁き]',
      requests: ['Close your eyes. Good night.'],
    });
  });
  test('keeps parenthesized Japanese after native v5 events', () => {
    const base = loadConfig('test.json', {
      read: () => JSON.stringify({ tts: { model: 'irodori-tts-v5-pdd2' } }),
    });
    for (const text of [
      '[囁き][soft inhale](おやすみ。)',
      '[囁き][soft inhale](3、2、1。)',
      '[囁き]<slow>[soft inhale](おやすみ。): 3、2、1。</slow>',
      '[囁き]<slow>[soft inhale](3、2、1。): 3、2、1。</slow>',
    ]) {
      expect(
        sayLine(
          text,
          loadConfig('stub', {
            read: () =>
              JSON.stringify({ tts: { english: true, language: 'ja', model: base.model } }),
          })
        )
      ).toEqual(sayLine(text, base));
    }
  });
  test.each([
    'password: <slow>testvalue</slow>',
    'API_KEY=<soft>testvalue</soft>',
    '**token:** <slow>testvalue</slow>',
  ])('redacts credentials inside scoped English requests: %s', (expr) => {
    const parsed = sayLine('[whisper] Hello. ' + expr, config());
    expect(parsed.ok).toBe(true);
    expect(JSON.stringify(parsed)).not.toContain('testvalue');
  });
  test.each([
    '__password:__',
    '***password:***',
    '[password:](https://example.org)',
    '[**password:**](link)',
    '~~__api_key:__~~',
    '__api_key__:',
    '_password:_',
  ])('masks %s before the first and second pass', (key) => {
    const text = 'Look. ' + key + ' testvalue Next.';
    expect(redactReply(text, true)).not.toContain('testvalue');
    expect(JSON.stringify(sayLine(text, config()))).not.toContain('testvalue');
    expect(toSpeech(text, config()).join(' ')).not.toContain('testvalue');
  });
  test('retries each sentence after a dropped quoted warning', async () => {
    const rest = 'The deployment is still running.';
    const input = '“Wait.” ' + rest;
    const synth = vi
      .spyOn(workers, 'englishTake')
      .mockResolvedValue({ pcm: Buffer.alloc(4 * 48000), rate: 24000 });
    const replies = [rest, 'Wait.', rest];
    vi.stubGlobal('fetch', async () => Response.json({ text: replies.shift() }));
    await speakJob({ requests: [input], harness: 'codex' }, config(), {
      play: vi.fn(),
      isAlive: () => true,
      log: vi.fn(),
    });
    expect(synth.mock.calls.map((args) => args[1])).toEqual([input, '“Wait.”', rest]);
  });
  test('progress bubble never gets a value after a bold assignment separator', async () => {
    const picked = selectProgress(
      {
        harness: 'dsh',
        event: 'post_tool',
        raw: { last_assistant_message: 'Hi. **password:** testvalue Next.' },
      },
      config(),
      { isPlaying: () => false, readState: () => ({}) }
    );
    expect(picked.ok).toBe(true);
    if (picked.ok) {
      expect(picked.redacted).not.toContain('testvalue');
      expect(
        JSON.stringify(
          await bubbleLines(picked.redacted, config(), {
            clean: picked.clean,
            harness: 'dsh',
            log: vi.fn(),
          })
        )
      ).not.toContain('testvalue');
    }
  });
  test('protects a separator inside the bold key and retains following text', () => {
    expect(toSpeech('Look. **password:** testvalue Next.', config()).join(' ')).toBe(
      'Look. password: Next.'
    );
    expect(toSpeech('Hello token=testvalue world.', config()).join(' ')).toContain('world.');
  });
  test('redacts assignments exposed by Markdown and other cleanup before chunking', async () => {
    for (const key of [
      '**password**',
      '~~API_KEY~~',
      '[password](https://example.org)',
      '**api-key**',
    ]) {
      const text = 'Hello. ' + key + ': testvalue';
      const parsed = sayLine(text, config());
      expect(parsed).toMatchObject({ ok: true });
      expect(JSON.stringify(parsed)).not.toContain('testvalue');
      expect(toSpeech(text, config(), { clean: true }).join('')).not.toContain('testvalue');
      expect(
        JSON.stringify(await bubbleLines(text, config(), { harness: 'codex', log: vi.fn() }))
      ).not.toContain('testvalue');
    }
  });
  test('rejects a lost sentence even if total coverage is high', () => {
    const rest = 'The deployment is still running.';
    expect(heardAll('Wait. ' + rest, rest, 0.65, true)).toBe(false);
    expect(heardAll('Wait. Wait. ' + rest, 'Wait, ' + rest, 0.65, true)).toBe(false);
    expect(heardAll('Wait. ' + rest, 'Wait, the deployment is still running', 0.65, true)).toBe(
      true
    );
  });
  test('keeps Japanese defaults and mixed technical replies unchanged', () => {
    expect(toSpeech(line, config(false))).toEqual([]);
    const ja = 'テストが通ったよ。Run this now. PRも出すね。';
    expect(toSpeech(ja, config(false))).toEqual(['テストが通ったよ。', 'PRも出すね。']);
    expect(toSpeech(ja, config()).join(' ')).toContain('Run this now.');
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
  test('keeps the explanation after a short English progress opener and starts on the opener', async () => {
    const sentences = [
      'Yes, that can happen.',
      'English progress reads a shortened version of my update directly, and it has a separate length limit from final replies.',
      'I’ll check your actual settings and how much of my last update made it through.',
    ];
    const text = sentences.join(' ');
    const voice = loadConfig('stub', {
      read: () => JSON.stringify({ progress: true, tts: { language: 'en', gapMs: 0, fadeMs: 0 } }),
    });
    const picked = selectProgress(
      { harness: 'codex', event: 'pre_tool', progressNote: { id: 'note', text } },
      voice,
      { isPlaying: () => false, readState: () => ({}) }
    );
    expect(picked.ok).toBe(true);
    if (!picked.ok) return;
    expect(picked.requests.join(' ')).toBe(text);
    expect(picked.requests.every((part) => part.length <= 140)).toBe(true);
    /** @type {string[]} */ const events = [];
    vi.spyOn(workers, 'englishTake').mockImplementation(async (_, input) => {
      events.push(input);
      return { pcm: Buffer.alloc(48000 * 10), rate: 24000 };
    });
    await speakJob({ requests: picked.requests, harness: 'codex', progress: true }, voice, {
      play: () => events.push('played'),
      isAlive: () => true,
      log: vi.fn(),
    });
    expect(events).toEqual(sentences.flatMap((s) => [s, 'played']));
  });
  test('raises only the default English progress budget and honors explicit overrides', () => {
    const read = (/** @type {object} */ tts) =>
      loadConfig('stub', { read: () => JSON.stringify({ progress: true, tts }) });
    expect(config().progress.maxChars).toBe(300);
    expect(read({ language: 'en' }).progress.maxChars).toBe(300);
    expect(read({ language: 'en', progress: { maxChars: 140 } }).progress.maxChars).toBe(140);
    expect(read({ language: 'en', progress: { maxChars: 0 } }).progress.maxChars).toBe(0);
    for (const language of ['ja', 'zh']) {
      expect(read({ language, english: true }).progress.maxChars).toBe(140);
    }
    const voice = read({ language: 'en' });
    const picked = selectProgress(
      {
        harness: 'dsh',
        event: 'post_tool',
        raw: { last_assistant_message: 'The next check is running. '.repeat(40) },
      },
      voice,
      { isPlaying: () => false, readState: () => ({}) }
    );
    expect(picked.ok && picked.requests.join(' ').length).toBeGreaterThan(260);
    expect(picked.ok && picked.requests.join(' ').length).toBeLessThanOrEqual(300);
    expect(voice.maxChars).toBe(600);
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
  test.each([
    [
      'Temperature: 5.4°C Humidity: 53% Chance of rain tonight: 0%',
      'Temperature: five point four degrees Celsius, humidity: fifty three percent, chance of rain tonight: zero percent.',
    ],
    [
      'It’s -1.5 °C. Tomorrow, 32°F!',
      'It is minus one point five degrees Celsius. Tomorrow, thirty-two degrees Fahrenheit.',
    ],
    ['Forty-five tests passed.', '45 tests passed.'],
    [
      'I ran 1,234 tests in 250 ms.',
      'I ran one thousand two hundred and thirty four tests in two hundred fifty milliseconds.',
    ],
    ['1.05 kg', 'one point zero five kilograms'],
    ['The drive has 32 GB.', 'The drive has thirty two gigabytes.'],
    ['Speed: 80 km/h.', 'Speed: eighty kilometers per hour.'],
    ['Rate: 100%.', 'Rate: one hundred per cent.'],
    ['The new laptop doesn’t even need Tailscale!', "The new laptop doesn't even need tail scale."],
    ['The new laptop doesn’t need tail scale.', 'The new laptop doesn’t need Tailscale!'],
    ['One million', '1,000,000'],
    ['[囁き]Just 1°C.', 'Just one degree Celsius.'],
  ])('accepts equivalent spoken English for %s', (input, heard) => {
    expect(heardAll(input, heard, 0.65, true)).toBe(true);
    expect(heardAll(heard, input, 0.65, true)).toBe(true);
  });
  test.each([
    ['It is 5.4°C.', 'It is five point three degrees Celsius.'],
    ['It is -1°C.', 'It is one degree Celsius.'],
    ['Only 50%.', 'Only five percent.'],
    ['Chance of rain: 0%', 'Chance of rain: zero.'],
    ['Temperature 5°C. Humidity 53%.', 'Humidity fifty three percent.'],
    ['Try Tailscale. Try Tailscale.', 'Try tail scale.'],
    ['I checked Tailscale.', 'I checked the scale.'],
    ['Version 13.', 'Version thirty.'],
    ['I will need 3 GB.', 'I will need three megabytes.'],
  ])('rejects missing or changed English in %s', (input, heard) => {
    expect(heardAll(input, heard, 0.65, true)).toBe(false);
  });

  test('speaks the weather once, with original text for synthesis and display', async () => {
    const input = 'Temperature: 5.4°C Humidity: 53% Chance of rain tonight: 0%';
    const transcribed =
      'Temperature: five point four degrees Celsius, humidity: fifty three percent, chance of rain tonight: zero percent.';
    const synth = vi
      .spyOn(workers, 'englishTake')
      .mockResolvedValue({ pcm: Buffer.alloc(48000 * 8), rate: 24000 });
    const asr = vi.fn(async () => Response.json({ text: transcribed }));
    vi.stubGlobal('fetch', asr);
    const onLine = vi.fn();
    await speakJob({ requests: [input], harness: 'codex' }, config(), {
      play: vi.fn(),
      onLine,
      isAlive: () => true,
      log: vi.fn(),
    });
    expect(synth).toHaveBeenCalledOnce();
    expect(synth.mock.calls[0][1]).toBe(input);
    expect(asr).toHaveBeenCalledOnce();
    expect(onLine).toHaveBeenCalledWith(input);
  });
  test.each([true, false])(
    'starts a complete sentence first and skips ASR only for progress=%s',
    async (progress) => {
      const first = 'I found the problem.';
      const last = 'I am running the tests again now.';
      const input = first + ' ' + last;
      /** @type {string[]} */ const events = [];
      vi.spyOn(workers, 'englishTake').mockImplementation(async (_, text) => {
        events.push('synth ' + text);
        return { pcm: Buffer.alloc(48000 * 4), rate: 24000 };
      });
      const transcripts = [first, last];
      const asr = vi.fn(async () => Response.json({ text: transcripts.shift() }));
      vi.stubGlobal('fetch', asr);
      await speakJob({ requests: [input], reply: input, progress, harness: 'codex' }, config(), {
        play: () => events.push('play'),
        isAlive: () => true,
        log: vi.fn(),
      });
      expect(events).toEqual(['synth ' + first, 'play', 'synth ' + last, 'play']);
      expect(asr).toHaveBeenCalledTimes(progress ? 0 : 2);
    }
  );
  test.each([true, false])(
    'starts a long English line at a clause break for progress=%s',
    async (progress) => {
      const parts = [
        'I checked the English and Mandarin speech settings,',
        'and both voices are working now.',
      ];
      const input = parts.join(' ');
      const spoken = [...parts];
      const synth = vi
        .spyOn(workers, 'englishTake')
        .mockResolvedValue({ pcm: Buffer.alloc(48000 * 7), rate: 24000 });
      const asr = vi.fn(async () => Response.json({ text: spoken.shift() }));
      vi.stubGlobal('fetch', asr);
      const onLine = vi.fn();
      await speakJob({ requests: [input], progress, harness: 'codex' }, config(), {
        play: vi.fn(),
        onLine,
        isAlive: () => true,
        log: vi.fn(),
      });
      expect(synth.mock.calls.map((c) => c[1])).toEqual(parts);
      expect(onLine.mock.calls.map((c) => c[0]).join(' ')).toBe(input);
      expect(asr).toHaveBeenCalledTimes(progress ? 0 : 2);
    }
  );
  test.each([
    'I compared all of the 1,234 records, including rows from the previous monthly release.',
    'I looked for updates to the English voice, and found none.',
    'I compared all of the languages in the settings, the menu, and the previews.',
  ])('avoids unnatural clause breaks in %s', async (text) => {
    const synth = vi
      .spyOn(workers, 'englishTake')
      .mockResolvedValue({ pcm: Buffer.alloc(48000 * 7), rate: 24000 });
    await speakJob({ requests: [text], progress: true, harness: 'codex' }, config(), {
      play: vi.fn(),
      isAlive: () => true,
      log: vi.fn(),
    });
    expect(synth.mock.calls.map((c) => c[1])).toEqual([text]);
  });
  test('checks duration even for English progress and stops before a superseded second part', async () => {
    let live = true;
    const asr = vi.fn();
    vi.stubGlobal('fetch', asr);
    const synth = vi
      .spyOn(workers, 'englishTake')
      .mockResolvedValueOnce({ pcm: Buffer.alloc(40), rate: 24000 })
      .mockResolvedValue({ pcm: Buffer.alloc(48000 * 2), rate: 24000 });
    const play = vi.fn(() => {
      live = false;
    });
    await speakJob(
      {
        requests: ['I found the problem. I am running the tests again now.'],
        progress: true,
        harness: 'codex',
      },
      config(),
      { play, isAlive: () => live, log: vi.fn() }
    );
    expect(synth.mock.calls.map((c) => c[1])).toEqual([
      'I found the problem.',
      'I found the problem.',
    ]);
    expect(play).toHaveBeenCalledOnce();
    expect(asr).not.toHaveBeenCalled();
  });
  test.each([
    ['Only fifty percent.', 'Only fifteen percent.'],
    ['The disk has 3 GB available.', 'The disk has three megabytes available.'],
    ['It is 5°C tonight.', 'It is five degrees Fahrenheit tonight.'],
    ['It is 5°C tonight.', 'It is five tonight.'],
    ['Battery: 15% remaining.', 'Battery: fifteen remaining.'],
    ['The disk is ready.', ''],
  ])('checks spoken quantities and units inside %s', (text, heard) => {
    expect(heardAll(text, heard, 0.65, true)).toBe(false);
  });
  test.each([
    ['The drive needs 3 GB.', 'The drive needs three GB.'],
    ['It took 15 ms.', 'It took fifteen ms.'],
    ['Run for 001 seconds.', 'Run for zero zero one seconds.'],
    ['Wind: 15 km/h.', 'Wind: fifteen km/h.'],
    ['Five degrees Celsius.', '5 °C.'],
  ])('matches numeric and written units in %s', (text, heard) => {
    expect(heardAll(text, heard, 0.65, true)).toBe(true);
  });
  test.each([
    'I checked the U.S. weather forecast for tomorrow.',
    'The code supports e.g. French and Japanese input.',
    'I checked with J. Smith about the change.',
  ])('preserves abbreviations in %s', async (text) => {
    const synth = vi
      .spyOn(workers, 'englishTake')
      .mockResolvedValue({ pcm: Buffer.alloc(48000 * 6), rate: 24000 });
    await speakJob({ requests: [text], progress: true, harness: 'codex' }, config(), {
      play: vi.fn(),
      log: vi.fn(),
      isAlive: () => true,
    });
    expect(synth.mock.calls.map((c) => c[1])).toEqual([text]);
  });
  test.each([
    ['I checked 20 files and 5 tests today.', 'I checked 25 tests today.'],
    ['Use plan B. Then run the tests.', 'Use plan. Then run the tests.'],
    ['The change took 5s today.', 'The change took five hours today.'],
    ['The temperature is -.5°C today.', 'The temperature is 5°C today.'],
    ['The temperature is .5°C today.', 'The temperature is 5°C today.'],
  ])('rejects missing numbers or endings in %s', (input, heard) => {
    expect(heardAll(input, heard, 0.65, true)).toBe(false);
  });
  test.each([
    ['The change took 5s today.', 'The change took five seconds today.'],
    ['Give it 2h.', 'Give it two hours.'],
    ['It took .5s.', 'It took zero point five seconds.'],
    [
      'The temperature is -.5°C today.',
      'The temperature is minus zero point five degrees Celsius today.',
    ],
    ['There are 20 files and 5 tests.', 'There are twenty files and five tests.'],
  ])('accepts matching quantities in %s', (input, heard) => {
    expect(heardAll(input, heard, 0.65, true)).toBe(true);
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
      const parts = whisper
        ? [line]
        : ['Oh, you fixed it already?', line.slice(line.indexOf('Let me see.'))];
      const transcripts = [...parts];
      const fetch = vi.fn(async () => Response.json({ text: transcripts.shift() }));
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
      expect(synth.mock.calls.map((c) => c[1])).toEqual(parts);
      for (const part of parts)
        expect(synth).toHaveBeenCalledWith(
          expect.anything(),
          part,
          whisper,
          undefined,
          expect.any(Function),
          !whisper
        );
      expect(play).toHaveBeenCalledTimes(parts.length);
      expect(fetch).toHaveBeenCalledTimes(parts.length);
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining('/transcriptions'),
        expect.objectContaining({ body: expect.any(FormData) })
      );
      expect(/** @type {any} */ (fetch.mock.calls)[0][1].body.get('language')).toBe('en');
    }
  );
});

test('English QA folds accents and keeps repeated final words before contractions', () => {
  expect(heardAll('Ete.', 'Été.', 0.65, true)).toBe(true);
  expect(heardAll('We are on it. It is ready.', "We are on it. It's ready.", 0.65, true)).toBe(
    true
  );
  expect(heardAll('We are on it. It’s ready.', 'We are on it. It is ready.', 0.65, true)).toBe(
    true
  );
  expect(heardAll('We are on it. It is ready.', "We are on. It's ready.", 0.65, true)).toBe(false);
});

test.each(['[囁き]<slow>[sigh](3、2、1。)</slow>', '[囁き][concerned]<slow>(3、2、1。)</slow>'])(
  'a native countdown with %s still uses the Japanese engine',
  (text) => {
    const ja = loadConfig('stub', {
      read: () => JSON.stringify({ tts: { model: 'irodori-tts-v5-pdd2' } }),
    });
    const selected = loadConfig('stub', {
      read: () =>
        JSON.stringify({ tts: { model: 'irodori-tts-v5-pdd2', english: true, language: 'ja' } }),
    });
    expect(sayLine(text, selected)).toEqual(sayLine(text, ja));
  }
);

test('explicit Japanese keeps native v5 dialogue over a legacy English flag', () => {
  const ja = loadConfig('stub', {
    read: () => JSON.stringify({ tts: { model: 'irodori-tts-v5-pdd2' } }),
  });
  const text = '[囁き]<slow>[tired](Hello!)</slow>';
  const selected = loadConfig('stub', {
    read: () =>
      JSON.stringify({ tts: { model: 'irodori-tts-v5-pdd2', english: true, language: 'ja' } }),
  });
  expect(sayLine(text, selected)).toEqual(sayLine(text, ja));
});
