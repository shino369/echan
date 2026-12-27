import { test, expect, vi, afterEach } from 'vitest';
import { loadConfig } from '../../src/voice/config.js';
import { toSpeech } from '../../src/voice/speech.js';
import { approvalLine } from '../../src/daemon/approval.js';
import { voxInput } from '../../src/voice/vox.js';
import { heardAll, heardMandarin, sayLine, speakJob } from '../../src/voice/say.js';
import { selectProgress } from '../../src/voice/hook.js';
import { bubbleLines } from '../../src/daemon/avatar.js';
import * as workers from '../../src/voice/english.js';
import * as vox from '../../src/voice/vox.js';

const cfg = (language = 'ja') =>
  loadConfig('stub', {
    read: () =>
      JSON.stringify({
        progress: true,
        tts: { language, model: 'irodori-tts-v5-pdd2', jev: false, gapMs: 0 },
      }),
  });
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
test('only an explicit language selects a worker', () => {
  expect(loadConfig('stub', { read: () => '{}' }).language).toBe('ja');
  expect(cfg('invalid').language).toBe('ja');
  expect(cfg('zh').language).toBe('zh');
  expect(cfg('en').language).toBe('en');
  expect(toSpeech('Only English.', cfg('ja'))).toEqual([]);
  expect(toSpeech('Only English.', cfg('zh'))).toEqual(['Only English.']);
  expect(toSpeech('完成。Next step.', cfg('en')).join(' ')).toContain('Next step.');
});
test.each(['**password:**', '**API_KEY：**', '<b>token</b>＝', '[pin：](docs)', '`password＝`'])(
  'Mandarin retains Traditional text and redacts %s',
  async (label) => {
    const text = '軟體更新完成了。Look! ' + label + ' testvalue';
    const config = cfg('zh');
    const picked = selectProgress(
      { harness: 'dsh', event: 'post_tool', raw: { last_assistant_message: text } },
      config,
      { isPlaying: () => false, readState: () => ({}) }
    );
    expect(picked.ok).toBe(true);
    if (!picked.ok) return;
    const parts = vi.fn();
    const bubble = await bubbleLines(picked.redacted.repeat(6), config, {
      harness: 'codex',
      parts,
      log: vi.fn(),
    });
    expect(parts).not.toHaveBeenCalled();
    const script = sayLine('[whisper] ' + text, config);
    expect(script).toMatchObject({ ok: true, tag: '[囁き]' });
    for (const output of [picked.requests, picked.redacted, bubble, script]) {
      expect(JSON.stringify(output)).toContain('軟體');
      expect(JSON.stringify(output)).not.toContain('testvalue');
    }
    expect(toSpeech('你回來啦。'.repeat(50), config).every((line) => line.length <= 60)).toBe(true);
    expect(
      toSpeech('軟體更新完成了。', { ...config, maxChars: 5 }).join('').length
    ).toBeLessThanOrEqual(5);
  }
);
test.each(['en', 'zh'])(
  'does not switch away from %s on mixed text, uses the selected ASR language',
  async (lang) => {
    const text = '軟體更新完成了。Hello!';
    const synth = vi
      .spyOn(workers, 'englishTake')
      .mockResolvedValue({ rate: 48000, pcm: Buffer.alloc(48000 * 8, 5) });
    const fetch = vi.fn(async () =>
      Response.json({ text: lang === 'zh' ? '软体更新完成了。Hello!' : text })
    );
    vi.stubGlobal('fetch', fetch);
    const onLine = vi.fn();
    await speakJob({ requests: [text], reply: text, tags: ['[囁き]'], harness: 'say' }, cfg(lang), {
      play: vi.fn(),
      onLine,
      isAlive: () => true,
      log: vi.fn(),
    });
    expect(synth).toHaveBeenCalledOnce();
    expect(synth.mock.calls[0][0]).toMatchObject({ language: lang });
    expect(synth.mock.calls[0][1]).toBe(text);
    expect(synth.mock.calls[0][2]).toBe(true);
    expect(onLine).toHaveBeenCalledWith('[囁き]' + text);
    expect(/** @type {any} */ (fetch.mock.calls)[0][1].body.get('language')).toBe(lang);
  }
);
test('Mandarin checks tolerate script variants but catch missing lines', () => {
  expect(heardMandarin('回來了。熱茶！', '回来了 热茶', 0.65)).toBe(true);
  expect(heardMandarin('回來了。熱茶！', '回来了', 0.5)).toBe(false);
  expect(heardMandarin('熱茶。熱茶！', '热茶', 0.5)).toBe(false);
  expect(heardMandarin('剛泡了兩杯熱茶。', '热茶', 0.65)).toBe(false);
  expect(heardMandarin('晚安。', '', 0.65)).toBe(false);
});
test.each(['Bash', 'Write', 'Read', 'WebFetch', 'private'])(
  'approval for %s only speaks a category',
  (tool_name) => {
    const raw = { tool_name, tool_input: 'private' };
    for (const harness of ['codex', 'claude']) {
      const en = approvalLine(raw, harness, 'en');
      const zh = approvalLine(raw, harness, 'zh');
      expect(en).toContain('permission');
      expect(zh).toContain(harness === 'codex' ? '確認' : '允許');
      expect(en + zh).not.toContain('private');
    }
  }
);
test('Mandarin ASR can hear sentence-final 了 as 啦 but must retain the ending', () => {
  expect(heardMandarin('好好休息了。', '好好休息啦！', 0.65)).toBe(true);
  expect(heardMandarin('好好休息了。', '好好休息！', 0.65)).toBe(false);
  expect(heardMandarin('好了嗎？', '好啦嗎', 0.65)).toBe(false);
});
test.each([
  '「API_KEY」：「sample hiddenword」',
  '『pin』＝『sample hiddenword』',
  '“password”：“sample hiddenword”',
  '‘token’：‘sample hiddenword’',
  '**「API_KEY」：** <code>sample hiddenword</code>',
])('masks quoted assignments for Mandarin %s', async (assignment) => {
  const text = '測試。' + assignment + '。晚安。';
  const config = cfg('zh');
  const picked = selectProgress(
    { harness: 'dsh', event: 'post_tool', raw: { last_assistant_message: text } },
    config,
    { isPlaying: () => false, readState: () => ({}) }
  );
  expect(picked.ok).toBe(true);
  if (!picked.ok) return;
  const lines = await bubbleLines(text, config, { harness: 'codex', log: vi.fn() });
  for (const output of [
    picked.requests,
    picked.redacted,
    lines,
    toSpeech(text, config),
    sayLine(text, config),
  ]) {
    expect(JSON.stringify(output)).toContain('晚安');
    expect(JSON.stringify(output)).not.toMatch(/sample|hiddenword/);
  }
});
test('manual direct speech retains button labels and skips stage directions', () => {
  expect(sayLine('請點選[設定]，然後按[確定]。', cfg('zh'))).toMatchObject({
    requests: ['請點選設定，然後按確定。'],
  });
  expect(
    sayLine('[whisper] Press [Enter] to continue. [soft inhale] Done.', cfg('en'))
  ).toMatchObject({ requests: ['Press Enter to continue. Done.'] });
});
test('Mandarin keeps spaces between English sentences in mixed text', () => {
  const text = '更新成功。Go now. Try later.';
  expect(toSpeech(text, cfg('zh'))).toEqual([text]);
  expect(sayLine(text, cfg('zh'))).toMatchObject({ requests: [text] });
});
test.each([
  [
    '現在氣溫是 5.4°C，濕度是 53%，今晚降雨機率是 0%。',
    '现在气温是五点四摄氏度，湿度是百分之五十三，今晚降雨几率是百分之零。',
  ],
  ['我已經跑完 45 個測試。', '我已经跑完四十五个测试。'],
  ['這次有四十五個測試。', '这次有四十五个测试。'],
  ['總共有 10,000 個測試。', '总共有一万个测试。'],
  ['總共有 12,345,678 筆資料。', '总共有一千二百三十四万五千六百七十八笔资料。'],
  ['總共有 100,010,005 筆資料。', '总共有一亿零一万零五笔资料。'],
  ['目前的編號為 12345。', '目前的编号为一二三四五。'],
  ['請記住編號 0012345。', '请记住编号零零一二三四五。'],
  ['現在氣溫是 5.4°C。', '現在氣溫是攝氏五點四度。'],
  ['今天降到 -2°C。', '今天降到零下二攝氏度。'],
  ['今天降到 -2°C。', '今天降到攝氏零下兩度。'],
  ['現在是 50°F。', '現在是華氏五十度。'],
  ['我先檢查一下這個檔案。', '我先检查下这个档案。'],
  ['平均需要 250 毫秒。', '平均需要兩百五十毫秒。'],
  ['還有 ２ 個測試。', '还有两个测试。'],
  ['現在還有 2 個測試。', '现在还有两个测试。'],
  ['剩餘 2 分鐘。', '剩余两分钟。'],
  ['還需要 2 小時。', '还需要两个小时。'],
  ['通過了 ４５ 個測試。', '通过了四十五个测试。'],
  ['還有 32 GB。', '还有三十二 GB。'],
  ['已經通過 100% 的測試。', '已经通过百分之百的测试。'],
  ['不需要再安裝 Tailscale。', '不需要再安装 Tail Scale。'],
  ['降到 -1.5°C。', '降到负一点五摄氏度。'],
])('checks spoken Mandarin numbers in %s', (text, heard) => {
  expect(heardMandarin(text, heard, 0.65)).toBe(true);
  expect(heardMandarin(heard, text, 0.65)).toBe(true);
});
test.each([
  ['濕度是 53%。', '濕度是百分之三十五。'],
  ['今天通過了四十五個測試。', '今天通过了十五个测试。'],
  ['剩餘兩分鐘。', '剩余三分钟。'],
  ['這次是一萬個測試。', '这次是十万个测试。'],
  ['剩餘 10,000 個測試。', '剩余一千个测试。'],
  ['這次的編號是 01234。', '这次的编号是一二三四。'],
  ['今天降到 -2°C。', '今天降到攝氏兩度。'],
  ['現在氣溫是 5.4°C。', '現在氣溫是華氏五點四度。'],
  ['今天通過了 ４５ 個測試。', '今天通过了十五个测试。'],
  ['通過了四十五個測試。', '通过了 １５ 个测试。'],
  ['完成了 ５０％ 的更新。', '完成了百分之五的更新。'],
  ['剩餘 2 分鐘。', '剩余两秒钟。'],
  ['今天通過了 45 個測試。', '今天通過了十五個測試。'],
  ['請安裝 Tailscale。', '請安裝 Tail。'],
  ['溫度是 5.4°C。', '溫度是五點四。'],
  ['溫度是 5.4°C。', '溫度是五點四華氏度。'],
  ['已經通過 10% 的測試。', '已經通過 10 的測試。'],
  ['已經通過全部的測試。', '已經通過全部的。'],
])('rejects an incomplete Mandarin reading of %s', (text, heard) =>
  expect(heardMandarin(text, heard, 0.65)).toBe(false)
);
test.each([
  ['已經載入這個字型。', '已经载入这个字形。'],
  ['我再幫你確認一下，等我一下喔。', '我再帮你确认一下，等我一下哦。'],
])('accepts a common ASR spelling without dropping the ending in %s', (text, heard) => {
  expect(heardMandarin(text, heard, 0.65)).toBe(true);
  expect(heardMandarin(heard, text, 0.65)).toBe(true);
});
test.each([
  ['已經載入這個字型。', '已经载入这个字。'],
  ['等我一下喔。', '等我一下。'],
  ['你說喔嗎？', '你說哦嗎？'],
  ['還有兩個字型。', '还有三个字形。'],
  ['等我一下喔。接著確認字型。', '接着确认字形。等我一下哦。'],
])('keeps checking actual words, order and numbers in %s', (text, heard) => {
  expect(heardMandarin(text, heard, 0.65)).toBe(false);
});
test('Mandarin progress skips transcription and recovers from silent audio without sending it to the player', async () => {
  const voice = cfg('zh');
  const text = '我先檢查一下設定。';
  const asr = vi.fn();
  vi.stubGlobal('fetch', asr);
  const pcm = Buffer.alloc(48000 * 4, 5);
  const synth = vi
    .spyOn(workers, 'englishTake')
    .mockResolvedValueOnce({ pcm: Buffer.alloc(48000 * 40), rate: 48000 })
    .mockResolvedValue({ pcm, rate: 48000 });
  const play = vi.fn(),
    onLine = vi.fn();
  await speakJob({ requests: [text], harness: 'codex', progress: true }, voice, {
    play,
    onLine,
    log: vi.fn(),
    isAlive: () => true,
  });
  expect(asr).not.toHaveBeenCalled();
  expect(synth).toHaveBeenCalledTimes(2);
  expect(synth.mock.calls[0][5]).toBe(true);
  expect(onLine).toHaveBeenCalledWith(text);
  expect(play).toHaveBeenCalledOnce();
});
test('rejects repeated silent Mandarin takes even with verification disabled', async () => {
  const asr = vi.fn();
  vi.stubGlobal('fetch', asr);
  vi.spyOn(workers, 'englishTake').mockResolvedValue({
    pcm: Buffer.alloc(48000 * 2, 0),
    rate: 48000,
  });
  const play = vi.fn();
  const result = await speakJob(
    { requests: ['測試。'], harness: 'codex' },
    { ...cfg('zh'), verifyTakes: false },
    { play, log: vi.fn(), isAlive: () => true }
  );
  expect(result).toBe(false);
  expect(play).not.toHaveBeenCalled();
  expect(asr).not.toHaveBeenCalled();
});
test.each([true, false])('short Mandarin lines stay together (progress %s)', async (progress) => {
  const text = '我先檢查一下設定。接著會重新跑一次測試。';
  const synth = vi
    .spyOn(workers, 'englishTake')
    .mockResolvedValue({ pcm: Buffer.alloc(48000 * 10, 7), rate: 48000 });
  const asr = vi.fn(async () => Response.json({ text }));
  vi.stubGlobal('fetch', asr);
  const onLine = vi.fn();
  await speakJob({ requests: [text], harness: 'codex', progress }, cfg('zh'), {
    play: vi.fn(),
    onLine,
    log: vi.fn(),
    isAlive: () => true,
  });
  expect(synth.mock.calls.map((c) => c[1])).toEqual([text]);
  expect(onLine.mock.calls.flat()).toEqual([text]);
  expect(asr).toHaveBeenCalledTimes(progress ? 0 : 1);
});

test.each([
  { limit: 12, ending: '接著會重新跑一次測試。' },
  { limit: 35, ending: '接著會重新跑一次剛剛在桌面上找到的問題，看看畫面有沒有跟著改變。' },
])(
  'a Mandarin final longer than $limit starts with the first complete sentence and verifies each take',
  async ({ limit, ending }) => {
    const parts = ['我先檢查一下設定。', ending];
    const synth = vi
      .spyOn(workers, 'englishTake')
      .mockResolvedValue({ pcm: Buffer.alloc(48000 * 12, 7), rate: 48000 });
    const heard = [...parts];
    const asr = vi.fn(async () => Response.json({ text: heard.shift() }));
    vi.stubGlobal('fetch', asr);
    const onLine = vi.fn();
    await speakJob(
      { requests: [parts.join('')], harness: 'codex' },
      { ...cfg('zh'), firstChunkChars: limit },
      {
        play: vi.fn(),
        onLine,
        log: vi.fn(),
        isAlive: () => true,
      }
    );
    expect(synth.mock.calls.map((c) => c[1])).toEqual(parts);
    expect(onLine.mock.calls.flat()).toEqual(parts);
    expect(asr).toHaveBeenCalledTimes(2);
  }
);

test('a Mandarin direction failure uses the usual speech failure path', async () => {
  vi.spyOn(vox, 'mandarinMood').mockImplementation(() => {
    throw new Error('direction unavailable');
  });
  const log = vi.fn();
  const result = await speakJob({ requests: ['我先檢查看看。'], harness: 'codex' }, cfg('zh'), {
    play: vi.fn(),
    isAlive: () => true,
    log,
  });
  expect(result).toBe(false);
  expect(log).toHaveBeenCalledWith('say: direction unavailable');
});

test('an omitted Mandarin opener cannot borrow its ending from the next sentence', async () => {
  const parts = ['這次沒有通過。', '等測試通過之後，我再提交變更。'];
  const text = parts.join('');
  expect(heardMandarin(text, parts[1], 0.65)).toBe(false);
  expect(heardMandarin(text, '这次没有通过，等测试通过之后我再提交变更。', 0.65)).toBe(true);
  expect(heardMandarin('更新好啦。更新好了就通知你。', '更新好了就通知你。', 0.65)).toBe(false);
  expect(heardMandarin('更新好啦。更新好了就通知你。', '更新好了，更新好了就通知你。', 0.65)).toBe(
    true
  );
  const synth = vi
    .spyOn(workers, 'englishTake')
    .mockResolvedValue({ pcm: Buffer.alloc(48000 * 8, 3), rate: 48000 });
  const heard = [parts[1], ...parts];
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ text: heard.shift() }))
  );
  const onLine = vi.fn();
  await speakJob({ requests: [text], harness: 'codex' }, cfg('zh'), {
    onLine,
    play: vi.fn(),
    log: vi.fn(),
    isAlive: () => true,
  });
  expect(synth.mock.calls.map((c) => c[1])).toEqual([text, ...parts]);
  expect(onLine.mock.calls.flat()).toEqual(parts);
});

test.each([
  ['這次沒有通過。', '通過。'],
  ['這次沒有通過。', '這次通過。'],
  ['這次不會刪除。', '這次會刪除。'],
  ['目前尚未成功。', '目前已經成功。'],
  ['這次已經通過。', '這次沒有通過。'],
  ['還要檢查圖示。', '圖示。'],
])('checks individual sentence coverage and polarity for %s', (sentence, clipped) => {
  const other = '我會再檢查程式然後重新跑測試。';
  expect(heardMandarin(sentence + other, clipped + other, 0.65)).toBe(false);
  expect(heardMandarin(other + sentence, other + clipped, 0.65)).toBe(false);
  expect(heardMandarin(sentence + other, sentence.replace('。', '，') + other, 0.65)).toBe(true);
});

test('joined Mandarin sentences still allow ASR punctuation and minor omissions', () => {
  expect(heardMandarin('先看一下結果。這次沒有通過。', '先看下结果，这次没通过。', 0.65)).toBe(
    true
  );
  expect(
    heardMandarin('我會測試，接著再測試。記得休息喔。', '我会测试，接着再测试，记得休息哦。', 0.65)
  ).toBe(true);
  expect(heardMandarin('這裡沒變。接著確認畫面。', '这里有变，接着没确认画面。', 0.65)).toBe(false);
});

test('matches the final occurrence of a repeated ending within each Mandarin sentence', () => {
  const line = '剛剛確認過的那一項原本確實已經通過，現在沒通過。';
  const heard = '刚确认过的那一项原本确实已经通过，现在没通过。';
  expect(heardMandarin(line, line, 0.65)).toBe(true);
  expect(heardMandarin(line + '我會再查。', heard + '我会再查。', 0.65)).toBe(true);
  expect(
    heardMandarin(line + '我會再查。', heard.replace('没通过', '通过') + '我会再查。', 0.65)
  ).toBe(false);
});

test.each([
  ['我先檢查一下 2 個檔案。', '我先检查下两个档案。'],
  ['今年是 2026 年。', '今年是二零二六年。'],
  ['今年是 2026年。', '今年是二〇二六年。'],
  ['過了 10000年。', '过了一万年。'],
  ['今年是 2026 年，還有 2 項。', '今年是二〇二六年，还有两项。'],
])('accepts equivalent Mandarin numbers in %s', (expected, heard) => {
  expect(heardMandarin(expected, heard, 0.65)).toBe(true);
  expect(heardMandarin(heard, expected, 0.65)).toBe(true);
});
test.each([
  ['今天跑了 11 下。', '今天跑了十下。'],
  ['過了 10000年。', '过了一千年。'],
  ['今年是 2026 年。', '今年是二〇二五年。'],
  ['我先檢查一下 2 個檔案。', '我先检查下三个档案。'],
])('rejects changed amounts in %s', (expected, heard) => {
  expect(heardMandarin(expected, heard, 0.65)).toBe(false);
});

test.each(['en', 'zh'])(
  'selects direct markup independently of the inactive Japanese engine for %s',
  (language) => {
    for (const model of ['drama-3-ja', 'irodori-tts-v5-pdd2', 'irodori-tts-40']) {
      const config = loadConfig('stub', {
        read: () => JSON.stringify({ tts: { model, language } }),
      });
      for (const tag of ['[soft inhale]', '[吐息]']) {
        expect(sayLine(tag + ' Press [enter] and [ok].', config)).toMatchObject({
          ok: true,
          tag: null,
          requests: ['Press enter and ok.'],
        });
      }
      expect(sayLine('[whisper] Press [tab]. [pause] Done.', config)).toMatchObject({
        tag: '[囁き]',
        requests: ['Press tab. Done.'],
      });
      expect(sayLine('Press [space bar] to continue.', config)).toMatchObject({
        requests: ['Press space bar to continue.'],
      });
      for (const text of [
        '[API_KEY]: sampleValue',
        'password [soft inhale]: sampleValue',
        '__「password」__：sampleValue',
        '***API_KEY：***「sampleValue twoParts」',
      ]) {
        const output = sayLine('Look. ' + text + ' Next.', config);
        expect(output.ok).toBe(true);
        expect(JSON.stringify(output)).not.toMatch(/sampleValue|twoParts/);
        expect(JSON.stringify(output)).toContain('Next.');
      }
      expect(toSpeech('請輸入 password：<your-password> 後重新啟動。', config).join('')).toContain(
        '後重新啟動。'
      );
    }
  }
);
test('keeps temperature signs and units when comparing English and Mandarin speech', () => {
  for (const [token, word] of [
    ['mins', 'minutes'],
    ['secs', 'seconds'],
  ]) {
    expect(
      heardAll('Wait 5 ' + token + ' please.', 'Wait five ' + word + ' please.', 0.65, true)
    ).toBe(true);
    expect(heardAll('Wait 5 ' + token + ' please.', 'Wait five hours please.', 0.65, true)).toBe(
      false
    );
  }
  expect(JSON.parse(voxInput('降到 -.5°C。', false, 42)).input).toContain('负0.5摄氏度');
  expect(heardMandarin('降到 -.5°C。', '降到负零点五摄氏度。', 0.65)).toBe(true);
  expect(heardMandarin('降到 -.5°C。', '降到零点五摄氏度。', 0.65)).toBe(false);
});
test.each([
  '他說"今天的工作完成了！"',
  '「今天的工作完成了。」',
  '今天的工作完成了！！',
  '「今天的工作完成了！！」',
])('keeps stops and closing marks on the Mandarin opener %s', async (first) => {
  const tail = '接下來要看看這個設定。';
  const take = vi
    .spyOn(workers, 'englishTake')
    .mockResolvedValue({ pcm: Buffer.alloc(48000 * 8, 2), rate: 48000 });
  await speakJob(
    { requests: [first + tail], harness: 'codex', progress: true },
    { ...cfg('zh'), firstChunkChars: 8 },
    { play: vi.fn(), isAlive: () => true, log: vi.fn() }
  );
  expect(take.mock.calls.map((c) => c[1])).toEqual([first, tail]);
});

test.each([
  ['請按 1 下載檔案，按 2 返回。', '请按下载档案，按 2 返回。', false],
  ['請按 1 下載檔案，按 2 返回。', '请按一下载档案，按二返回。', true],
  ['請敲 1 下，再敲 2 下。', '请敲下，再敲 2 下。', false],
  ['過了一千年。', '过了 1000 年。', true],
  ['過了1000年。', '过了一千年。', true],
  ['已經過了兩千年。', '已经过了 2000 年。', true],
  ['一共有 2026 年。', '一共有二千零二十六年。', true],
  ['今年是 2026年。', '今年是二〇二五年。', false],
])('distinguishes fillers, digits, years and durations in %s versus %s', (expected, heard, ok) => {
  expect(heardMandarin(expected, heard, 0.65)).toBe(ok);
  expect(heardMandarin(heard, expected, 0.65)).toBe(ok);
});

test.each(['他說"今天的工作完成了！"', '「今天的工作完成了。」', '「今天的工作完成了！！」'])(
  'keeps closing marks on Mandarin ASR retries for %s',
  async (first) => {
    const parts = [first, '接下來要看看這個設定。'];
    const text = parts.join('');
    const synth = vi
      .spyOn(workers, 'englishTake')
      .mockResolvedValue({ pcm: Buffer.alloc(48000 * 12, 2), rate: 48000 });
    const heard = ['少了。', ...parts];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ text: heard.shift() }))
    );
    const onLine = vi.fn();
    await speakJob({ requests: [text], tags: [null], harness: 'say' }, cfg('zh'), {
      play: vi.fn(),
      onLine,
      log: vi.fn(),
      isAlive: () => true,
    });
    expect(synth.mock.calls.map((c) => c[1])).toEqual([text, ...parts]);
    expect(onLine.mock.calls.flat()).toEqual(parts);
  }
);

test('English retains emphasized token counts but still masks numeric passwords', () => {
  const text = 'Report total_tokens: **1200** remaining. password: **564823** Next.';
  const config = cfg('en');
  for (const result of [toSpeech(text, config), sayLine(text, config)]) {
    expect(JSON.stringify(result)).toContain('1200');
    expect(JSON.stringify(result)).not.toContain('564823');
  }
});

test.each([
  ['請敲 1 下，再敲 2 下。', '请敲一下，再敲两下。', true],
  ['請敲 1 下，再敲 2 下。', '请敲下，再敲两下。', false],
  ['我先檢查一下 2 個結果。', '我先检查下两个结果。', true],
  ['我先檢查一下 2 個結果。', '我先检查下三个结果。', false],
])('counts an explicit single action and distinguishes a filler in %s', (a, b, ok) => {
  expect(heardMandarin(a, b, 0.65)).toBe(ok);
  expect(heardMandarin(b, a, 0.65)).toBe(ok);
});
test('speaks the circle in a Mandarin year as zero without changing the bubble', () => {
  const text = '今年是二〇二六年。';
  expect(JSON.parse(voxInput(text, false, 42)).input).toContain('二零二六年');
  expect(toSpeech(text, cfg('zh'))).toEqual([text]);
});
