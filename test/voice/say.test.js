import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
  detectEngine,
  IRODORI_DEFAULTS,
  loadConfig,
  resolveModelPreset,
} from '../../src/voice/config.js';
import {
  claimGeneration,
  isCurrentGeneration,
  isOurProcess,
  stopRecorded,
  windowsCommandLines,
} from '../../src/voice/proc.js';
import {
  displayLine,
  formatIrodoriInput,
  heardAll,
  heardCoverage,
  lazyPlayer,
  looksCut,
  packPart,
  playerArgs,
  polishPcm,
  sayLine,
  scopedTags,
  shouldUseSpoken,
  speakAll,
  speakParts,
  speechRequestBody,
  synthesize,
  tailSounding,
} from '../../src/voice/say.js';

describe('loadConfig', () => {
  /** @param {object} raw */
  const load = (raw) =>
    loadConfig('/data/config.json', {
      voiceDir: '/plug',
      read: vi.fn(() => JSON.stringify(raw)),
      home: '/home/me',
    });

  test('should merge config.json over the defaults and expand ~ and relative paths', () => {
    const config = load({
      tts: {
        port: 9000,
        model: '~/m.gguf',
        style: { tagger: 'agent' },
      },
    });
    expect(config.port).toBe(9000);
    expect(config.model).toBe(path.join('/home/me', 'm.gguf'));
    expect(config.voiceFile).toBe(path.join('/plug', 'voices/echan.voice.gguf'));
    expect(config.style?.tagger).toBe('agent');
    expect(config.style?.default).toBe('[甘えるように]');
    expect(config.maxChars).toBe(600);
    expect(config.chunkChars).toBe(50);
    expect(config.leadMs).toBe(400);
    expect(config.gapMs).toBe(500);
    expect(config.fadeMs).toBe(12);
    expect(config.synthTimeoutMs).toBe(45000);
    expect(config.jev).toBe(true);
    expect(config.packChars).toBe(45);
    expect(config.firstChunkChars).toBe(35);
    expect(config.asr).toBe('haas-ja-v1.5');
    expect(config.asrTimeoutMs).toBe(3000);
    expect(config.asrMinCoverage).toBe(0.65);
    expect(config.tagger.agy.model).toBe('gemini-4-helium-low');
  });

  test('should merge spoken settings over their defaults', () => {
    const config = load({ tts: { speak: 'chunks', spoken: { minChars: 300 } } });
    expect(config.speak).toBe('chunks');
    expect(config.spoken).toEqual({
      writer: 'agent',
      byHarness: {},
      minChars: 300,
      maxChars: 200,
      chunkChars: 200,
      inputChars: 6000,
      timeoutMs: 20000,
    });
  });

  test('should default to the one-call summary', () => {
    expect(load({}).speak).toBe('summary');
  });

  test('should use the defaults when config.json is missing', () => {
    const read = vi.fn(() => {
      throw Object.assign(new Error('nope'), { code: 'ENOENT' });
    });
    expect(
      loadConfig('/data/config.json', { voiceDir: '/plug', read, home: '/home/me' }).port
    ).toBe(8199);
  });

  test('should keep style null when config turns tags off', () => {
    expect(load({ tts: { style: null } }).style).toBeNull();
  });

  test('should read progress enabled from top-level flag and tuning from tts.progress', () => {
    expect(load({ progress: true }).progress).toEqual({
      enabled: true,
      cooldownMs: 4000,
      skipWhilePlaying: true,
      maxChars: 140,
    });
    expect(load({ progress: true, tts: { progress: { cooldownMs: 2500 } } }).progress).toEqual({
      enabled: true,
      cooldownMs: 2500,
      skipWhilePlaying: true,
      maxChars: 140,
    });
  });

  test('should disable Jev and switch the default tagger to agent when jev is false', () => {
    const cfg = load({ tts: { jev: false } });
    expect(cfg.jev).toBe(false);
    expect(cfg.style?.tagger).toBe('agent');
    expect(cfg.spoken.writer).toBe('agent');

    const explicit = load({ tts: { jev: false, style: { tagger: 'rules' } } });
    expect(explicit.style?.tagger).toBe('rules');
  });

  test('should detect Irodori-TTS models, preserve catalog names, and switch default voiceFile', () => {
    const cfg = load({
      tts: {
        model: 'irodori-tts-mf',
        irodori: { steps: 16, tagEmoji: { '[甘えるように]': '' } },
      },
    });
    expect(cfg.engine).toBe('irodori');
    expect(cfg.model).toBe('irodori-tts-mf');
    expect(cfg.voiceFile).toBe(path.join('/plug', 'voices/echan-irodori.voice.gguf'));
    expect(cfg.irodori.steps).toBe(16);
    expect(cfg.irodori.tagEmoji['[甘えるように]']).toBe('');
    expect(cfg.irodori.tagEmoji['[囁き]']).toBe('👂');

    const localIrodori = load({
      tts: {
        model: '~/Models/Irodori-TTS-859M-v4.1-F16.gguf',
        voiceFile: 'voices/custom.voice.gguf',
      },
    });
    expect(localIrodori.engine).toBe('irodori');
    expect(localIrodori.model).toBe(path.join('/home/me', 'Models/Irodori-TTS-859M-v4.1-F16.gguf'));
    expect(localIrodori.voiceFile).toBe(path.join('/plug', 'voices/custom.voice.gguf'));

    expect(detectEngine('custom.gguf', 'irodori')).toBe('irodori');
    expect(detectEngine('irodori-tts-mf', 'drama')).toBe('drama');
    expect(detectEngine('drama-3')).toBe('drama');

    expect(resolveModelPreset('irodori-tts-40')).toEqual({
      preset: 'irodori-tts-40',
      model: 'irodori-tts',
      engine: 'irodori',
      steps: 40,
      codecDecoder: null,
    });
    expect(resolveModelPreset('drama-3-ja').engine).toBe('drama');

    const presetCfg = load({ tts: { model: 'irodori-tts-16' } });
    expect(presetCfg.model).toBe('irodori-tts');
    expect(presetCfg.engine).toBe('irodori');
    expect(presetCfg.irodori.steps).toBe(16);
    expect(presetCfg.voiceFile).toBe(path.join('/plug', 'voices/echan-irodori.voice.gguf'));
  });
});

describe('loadConfig asr', () => {
  /** @param {object} tts */
  const load = (tts) =>
    loadConfig('/data/config.json', {
      voiceDir: '/plug',
      read: vi.fn(() => JSON.stringify({ tts })),
      home: '/home/me',
    });

  test('should default to Haas-ja-v1.5 and pass any model name through', () => {
    expect(load({}).asr).toBe('haas-ja-v1.5');
    expect(load({ asr: 'qwen3-asr-0.6b' }).asr).toBe('qwen3-asr-0.6b');
    expect(load({ asr: 'cohere-transcribe-2.0' }).asr).toBe('cohere-transcribe-2.0');
  });

  test('should treat false like null: the check is off', () => {
    expect(load({ asr: false }).asr).toBeNull();
    expect(load({ asr: null }).asr).toBeNull();
  });
});

describe('loadConfig on Windows', () => {
  test('should default speech to the install.ps1 location', () => {
    const read = vi.fn(() => '{}');
    const config = loadConfig('C:/data/config.json', {
      voiceDir: 'C:/k/plug',
      read,
      home: 'C:/Users/me',
      platform: 'win32',
    });
    expect(config.speech.replaceAll('\\', '/')).toBe(
      'C:/Users/me/AppData/Local/Programs/speech.cpp/current/speech.exe'
    );
  });
});

describe('isOurProcess', () => {
  test('should match the command line on macOS and Linux', () => {
    const spawn = vi.fn(() => ({
      status: 0,
      stdout: '/usr/bin/node /x/say.js job.json\n',
    }));
    expect(isOurProcess(12, ['say.js'], 'darwin', /** @type {any} */ (spawn))).toBe(true);
    expect(spawn).toHaveBeenCalledWith('ps', ['-o', 'command=', '-p', '12'], expect.anything());
  });

  test('should reject an unrelated process', () => {
    const spawn = vi.fn(() => ({
      status: 0,
      stdout: '/usr/bin/vim notes.txt\n',
    }));
    expect(isOurProcess(12, ['say.js'], 'darwin', /** @type {any} */ (spawn))).toBe(false);
  });

  test('should match the command line on Windows, where say.js runs as node.exe', () => {
    const spawn = vi.fn(() => ({
      status: 0,
      stdout: '"C:\\Program Files\\nodejs\\node.exe" C:\\k\\say.js job.json\r\n',
    }));
    expect(isOurProcess(12, ['say.js'], 'win32', /** @type {any} */ (spawn))).toBe(true);
    expect(spawn).toHaveBeenCalledWith(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "(Get-CimInstance Win32_Process -Filter 'ProcessId=12').CommandLine",
      ],
      expect.anything()
    );
  });

  test('should reject a pid that is gone on Windows', () => {
    const spawn = vi.fn(() => ({ status: 0, stdout: '' }));
    expect(isOurProcess(12, ['ffplay'], 'win32', /** @type {any} */ (spawn))).toBe(false);
  });

  test('should reject a pid that is not a positive integer', () => {
    expect(isOurProcess(-1, ['say.js'], 'darwin', vi.fn())).toBe(false);
  });
});

describe('stopRecorded', () => {
  test('should kill only recorded pids that are still ours, then remove the file', () => {
    const fs = {
      readFileSync: vi.fn(() => JSON.stringify({ pid: 10, player: 11 })),
      rmSync: vi.fn(),
    };
    const kill = vi.fn();
    const ours = vi.fn((pid) => pid === 10);
    stopRecorded(
      '/s/say.pid',
      { say: ['say.js'], player: ['ffplay'] },
      { fs: /** @type {any} */ (fs), kill, ours }
    );
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(10);
    expect(fs.rmSync).toHaveBeenCalledWith('/s/say.pid', { force: true });
  });

  test('should do nothing without a pid file', () => {
    const fs = {
      readFileSync: vi.fn(() => {
        throw new Error('ENOENT');
      }),
      rmSync: vi.fn(),
    };
    const kill = vi.fn();
    stopRecorded('/s/say.pid', { say: ['say.js'] }, { fs, kill, ours: () => true });
    expect(kill).not.toHaveBeenCalled();
  });

  test('should batch-query both Windows PIDs in a single CIM call', () => {
    const files = {
      readFileSync: vi.fn(() => JSON.stringify({ pid: 10, player: 11 })),
      rmSync: vi.fn(),
    };
    const spawn = vi.fn(() => ({
      status: 0,
      stdout: '10\tnode.exe C:\\k\\say.js job.json\r\n11\tffplay.exe -nodisp -\r\n',
    }));
    const kill = vi.fn();
    stopRecorded(
      '/s/say.pid',
      { say: ['say.js'], player: ['ffplay'] },
      { fs: /** @type {any} */ (files), kill, platform: 'win32', spawn: /** @type {any} */ (spawn) }
    );
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledTimes(2);
    expect(kill).toHaveBeenNthCalledWith(1, 11);
    expect(kill).toHaveBeenNthCalledWith(2, 10);
  });
});

describe('generation fencing', () => {
  test('should mark only the latest claimed generation as current', () => {
    const store = new Map();
    const files = {
      mkdirSync: vi.fn(),
      writeFileSync: vi.fn((p, data) => store.set(p, String(data))),
      readFileSync: vi.fn((p) => {
        if (!store.has(p)) throw new Error('ENOENT');
        return store.get(p);
      }),
    };
    const g1 = claimGeneration('/state', { fs: files, token: 'gen-1' });
    expect(isCurrentGeneration('/state', g1, { fs: files })).toBe(true);
    const g2 = claimGeneration('/state', { fs: files, token: 'gen-2' });
    expect(isCurrentGeneration('/state', g1, { fs: files })).toBe(false);
    expect(isCurrentGeneration('/state', g2, { fs: files })).toBe(true);
  });

  test('windowsCommandLines should parse tab-separated PID and command line rows', () => {
    const spawn = vi.fn(() => ({
      status: 0,
      stdout: '42\t"node.exe" say.js\r\n99\tffplay -i -\r\n',
    }));
    const map = windowsCommandLines([42, 99, -1], /** @type {any} */ (spawn));
    expect(map.get(42)).toContain('say.js');
    expect(map.get(99)).toContain('ffplay');
    expect(map.size).toBe(2);
  });
});

describe('looksCut', () => {
  test('should flag audio under 0.3 s', () => {
    expect(looksCut(2 * 44100 * 0.2, 44100, 'あいう')).toBe(true);
  });

  test('should flag more than 8 characters per second of audio', () => {
    expect(looksCut(2 * 44100 * 1, 44100, 'あいうえおかきくけこ')).toBe(true);
  });

  test('should accept a normal take and ignore the tag', () => {
    expect(looksCut(2 * 44100 * 2, 44100, '[優しく]あいうえおかきくけこ')).toBe(false);
  });

  test('should not count punctuation, spaces, or brackets', () => {
    expect(looksCut(2 * 44100 * 0.37, 44100, '[甘えるように]うん。')).toBe(false);
  });

  test('should count Latin letters at half weight', () => {
    // 20 kana/kanji + 14 letters = 27 weighted characters in 3.6 s: 7.5 per second
    expect(
      looksCut(
        2 * 44100 * 3.6,
        44100,
        '結論は、タグ選びの既定は agent（Haiku / Luna のヘッドレス呼び出し）。'
      )
    ).toBe(false);
  });

  test('should still flag a take that dropped most of a sentence', () => {
    expect(looksCut(2 * 44100 * 0.84, 44100, '設計書、直しておいたからね。')).toBe(true);
  });

  test('should count inline tags of a packed request as no speech', () => {
    expect(looksCut(2 * 44100 * 2, 44100, '[優しく]あいうえお。[得意げに]かきくけこ。')).toBe(
      false
    );
  });

  test('should ignore scoped tag markup in v5 script lines', () => {
    expect(looksCut(2 * 44100 * 1, 44100, '<whisper><soft>こんにちは。</soft></whisper>')).toBe(
      false
    );
  });
});

describe('playerArgs', () => {
  test('should play raw mono 16-bit PCM from stdin at the given rate', () => {
    expect(playerArgs(null, 44100)).toEqual([
      'ffplay',
      [
        '-loglevel',
        'error',
        '-nodisp',
        '-autoexit',
        '-f',
        's16le',
        '-ar',
        '44100',
        '-ch_layout',
        'mono',
        '-i',
        '-',
      ],
    ]);
  });

  test('should use config.player with {rate} filled in', () => {
    expect(playerArgs(['play', '-r', '{rate}', '-'], 22050)).toEqual([
      'play',
      ['-r', '22050', '-'],
    ]);
  });
});

/** PCM of `seconds` at 44.1 kHz. @param {number} seconds */
const pcm = (seconds) => Buffer.alloc(Math.round(2 * 44100 * seconds));

/**
 * A 200 Hz tone at `amp` for `seconds`, then `tail` seconds at `tailAmp`.
 *
 * @param {number} seconds
 * @param {{ amp?: number, tail?: number, tailAmp?: number, rate?: number }} [opts]
 */
const tone = (seconds, { amp = 10000, tail = 0, tailAmp = 0, rate = 48000 } = {}) => {
  const n = Math.round(seconds * rate);
  const m = Math.round(tail * rate);
  const out = Buffer.alloc(2 * (n + m));
  for (let i = 0; i < n + m; i++) {
    const a = i < n ? amp : tailAmp;
    out.writeInt16LE(Math.round(a * Math.sin((2 * Math.PI * 200 * i) / rate)), 2 * i);
  }
  return out;
};

describe('tailSounding', () => {
  test('should flag a take that still sounds in its last 50 ms', () => {
    expect(tailSounding(tone(1), 48000)).toBe(true);
  });

  test('should accept a take that ends in silence', () => {
    expect(tailSounding(tone(1, { tail: 0.1 }), 48000)).toBe(false);
  });

  test('should draw the line 35 dB below the loudest 50 ms', () => {
    // 10000 → 100 is -40 dB (ends quietly); 10000 → 300 is about -30 dB (still sounding).
    expect(tailSounding(tone(1, { tail: 0.1, tailAmp: 100 }), 48000)).toBe(false);
    expect(tailSounding(tone(1, { tail: 0.1, tailAmp: 300 }), 48000)).toBe(true);
  });

  test('should measure whole 50 ms frames from the start and ignore a partial last frame', () => {
    // 1.0 s of tone, 50 ms of silence, then 10 ms of tone that does not fill a frame.
    const take = Buffer.concat([tone(1, { tail: 0.05 }), tone(0.01)]);
    expect(tailSounding(take, 48000)).toBe(false);
  });

  test('should return at once for a sample rate too low to hold a 50 ms frame', () => {
    expect(tailSounding(tone(1), 10)).toBe(false);
    expect(tailSounding(tone(1), 0)).toBe(false);
  });

  test('should not flag silence, a take under two frames, or an odd byte count', () => {
    expect(tailSounding(Buffer.alloc(96000), 48000)).toBe(false);
    expect(tailSounding(tone(0.08), 48000)).toBe(false);
    expect(tailSounding(Buffer.concat([tone(1, { tail: 0.1 }), Buffer.alloc(1)]), 48000)).toBe(
      false
    );
  });
});

describe('speakAll', () => {
  test('should tag every request when the tagger answers within firstWaitMs', async () => {
    const synth = vi.fn(async () => ({ pcm: pcm(2), rate: 44100 }));
    const play = vi.fn();
    await speakAll(['えらいね。', '次は？'], {
      tags: Promise.resolve({ tags: ['[優しく]', '[甘えるように]'] }),
      fallback: () => '[rules]',
      firstWaitMs: 1000,
      synth,
      play,
      gapMs: 250,
      verifyTakes: true,
    });
    expect(/** @type {any} */ (synth).mock.calls.map((/** @type {any} */ c) => c[0])).toEqual([
      '[優しく]えらいね。',
      '[甘えるように]次は？',
    ]);
    expect(play).toHaveBeenCalledTimes(4);
    expect(play.mock.calls[1][0].length).toBe(2 * Math.round(44100 * 0.25));
  });

  test('should announce each line with its tag just before its take plays', async () => {
    /** @type {string[]} */
    const order = [];
    await speakAll(['えらいね。', '次は？'], {
      tags: Promise.resolve({ tags: ['[優しく]', null] }),
      fallback: () => null,
      firstWaitMs: 1000,
      synth: async () => ({ pcm: pcm(2), rate: 44100 }),
      play: (/** @type {Buffer} */ b) => order.push(`play ${b.length}`),
      onLine: (/** @type {string} */ line) => order.push(`line ${line}`),
      gapMs: 0,
      verifyTakes: false,
    });
    expect(order).toEqual([
      'line [優しく]えらいね。',
      `play ${pcm(2).length}`,
      'line 次は？',
      `play ${pcm(2).length}`,
    ]);
  });

  test('should start request 1 with the rules tag when the tagger is late, then use its tags', async () => {
    /** @type {(v: { tags: string[] }) => void} */
    let answer = () => {};
    const tags = new Promise((resolve) => (answer = resolve));
    const synth = vi.fn(async (input) => {
      if (input.endsWith('えらいね。')) answer({ tags: ['[優しく]', '[心配そうに]'] });
      return { pcm: pcm(2), rate: 44100 };
    });
    await speakAll(['えらいね。', '失敗したの。'], {
      tags,
      fallback: () => '[rules]',
      firstWaitMs: 10,
      synth,
      play: vi.fn(),
      gapMs: 0,
      verifyTakes: true,
    });
    expect(synth.mock.calls.map((c) => c[0])).toEqual([
      '[rules]えらいね。',
      '[心配そうに]失敗したの。',
    ]);
  });

  test('should use the rules when the tagger fails', async () => {
    const synth = vi.fn(async () => ({ pcm: pcm(2), rate: 44100 }));
    await speakAll(['えらいね。'], {
      tags: Promise.reject(new Error('down')),
      fallback: () => '[rules]',
      firstWaitMs: 1000,
      synth,
      play: vi.fn(),
      gapMs: 0,
      verifyTakes: true,
    });
    expect(/** @type {any} */ (synth).mock.calls[0][0]).toBe('[rules]えらいね。');
  });

  test('should send untagged text when there is no tag', async () => {
    const synth = vi.fn(async () => ({ pcm: pcm(2), rate: 44100 }));
    await speakAll(['えらいね。'], {
      tags: Promise.resolve({ tags: [null] }),
      fallback: () => null,
      firstWaitMs: 1000,
      synth,
      play: vi.fn(),
      gapMs: 0,
      verifyTakes: true,
    });
    expect(/** @type {any} */ (synth).mock.calls[0][0]).toBe('えらいね。');
  });

  test('should keep an inline breath only on the first piece of a retried quote', async () => {
    const quote = '[soft inhalation]「本当？好き？」';
    const synth = vi.fn(async (input) => ({ pcm: pcm(input === quote ? 0.1 : 2), rate: 44100 }));
    await speakAll(['ねえ。', quote], {
      tags: Promise.resolve({ tags: [null, null] }),
      fallback: () => null,
      firstWaitMs: 0,
      synth,
      play: vi.fn(),
      gapMs: 0,
      verifyTakes: true,
    });
    expect(synth.mock.calls.map(([input]) => input)).toEqual([
      'ねえ。',
      quote,
      '[soft inhalation]「本当？',
      '好き？」',
    ]);
  });

  test('should retry a cut take with another seed at most twice', async () => {
    const synth = vi
      .fn()
      .mockResolvedValueOnce({ pcm: pcm(0.1), rate: 44100 })
      .mockResolvedValueOnce({ pcm: pcm(0.1), rate: 44100 })
      .mockResolvedValueOnce({ pcm: pcm(0.1), rate: 44100 });
    const play = vi.fn();
    const log = vi.fn();
    await speakAll(['あいうえおかきくけこ。'], {
      tags: Promise.resolve({ tags: [null] }),
      fallback: () => null,
      firstWaitMs: 0,
      synth,
      play,
      gapMs: 0,
      verifyTakes: true,
      log,
    });
    expect(synth).toHaveBeenCalledTimes(3);
    expect(synth.mock.calls[1][1]).toEqual(expect.any(Number));
    expect(play).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/cut/));
  });

  test('should retry an Irodori take whose ending still sounds, then play the good one', async () => {
    const cut = { pcm: tone(2), rate: 48000 };
    const good = { pcm: tone(2, { tail: 0.1 }), rate: 48000 };
    const synth = vi.fn().mockResolvedValueOnce(cut).mockResolvedValueOnce(good);
    const play = vi.fn();
    const log = vi.fn();
    const transcribe = vi.fn(async () => 'あいうえおかきくけこ');
    await speakAll(['あいうえおかきくけこ。'], {
      tags: Promise.resolve({ tags: [null] }),
      fallback: () => null,
      firstWaitMs: 0,
      synth,
      play,
      transcribe,
      gapMs: 0,
      verifyTakes: true,
      tailCheck: true,
      log,
    });
    expect(synth).toHaveBeenCalledTimes(2);
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(play).toHaveBeenCalledWith(good.pcm, 48000);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/cut ending.*attempt 1/));
  });

  test('should check Irodori endings with ASR off, and leave Drama endings alone', async () => {
    const sounding = { pcm: tone(2), rate: 48000 };
    const irodori = vi.fn(async () => sounding);
    await speakAll(['あいうえおかきくけこ。'], {
      tags: Promise.resolve({ tags: [null] }),
      fallback: () => null,
      firstWaitMs: 0,
      synth: irodori,
      play: vi.fn(),
      gapMs: 0,
      verifyTakes: true,
      tailCheck: true,
    });
    expect(irodori).toHaveBeenCalledTimes(3);

    const drama = vi.fn(async () => sounding);
    await speakAll(['あいうえおかきくけこ。'], {
      tags: Promise.resolve({ tags: [null] }),
      fallback: () => null,
      firstWaitMs: 0,
      synth: drama,
      play: vi.fn(),
      gapMs: 0,
      verifyTakes: true,
    });
    expect(drama).toHaveBeenCalledTimes(1);
  });

  test('should not retry when verifyTakes is false', async () => {
    const synth = vi.fn(async () => ({ pcm: pcm(0.1), rate: 44100 }));
    await speakAll(['あいうえお。'], {
      tags: Promise.resolve({ tags: [null] }),
      fallback: () => null,
      firstWaitMs: 0,
      synth,
      play: vi.fn(),
      gapMs: 0,
      verifyTakes: false,
    });
    expect(synth).toHaveBeenCalledTimes(1);
  });

  test('should stop when a request fails', async () => {
    const synth = vi.fn(async () => {
      throw new Error('engine gone');
    });
    await expect(
      speakAll(['a。', 'b。'], {
        tags: Promise.resolve({ tags: [null, null] }),
        fallback: () => null,
        firstWaitMs: 0,
        synth,
        play: vi.fn(),
        gapMs: 0,
        verifyTakes: true,
      })
    ).rejects.toThrow('engine gone');
    expect(synth).toHaveBeenCalledTimes(1);
  });

  test('should pack same-tag sentences only after tags arrive and keep first chunk short', async () => {
    const synth = vi.fn(async () => ({ pcm: pcm(3), rate: 44100 }));
    await speakAll(
      ['おまたせ、おじさん。', 'これは別の感情だよ。', 'えらいえらい。', 'よくがんばったね。'],
      {
        tags: Promise.resolve({
          tags: ['[甘えるように]', '[からかうように]', '[優しく]', '[優しく]'],
        }),
        fallback: () => '[甘えるように]',
        firstWaitMs: 1000,
        packChars: 45,
        chunkChars: 50,
        firstChunkChars: 20,
        synth,
        play: vi.fn(),
        gapMs: 0,
        verifyTakes: true,
      }
    );
    expect(/** @type {any} */ (synth).mock.calls.map((/** @type {any} */ c) => c[0])).toEqual([
      '[甘えるように]おまたせ、おじさん。',
      '[からかうように]これは別の感情だよ。',
      '[優しく]えらいえらい。よくがんばったね。',
    ]);
  });

  test('should abort immediately when superseded by a newer generation', async () => {
    let alive = true;
    const synth = vi.fn(async () => {
      alive = false;
      return { pcm: pcm(2), rate: 44100 };
    });
    const play = vi.fn();
    await speakAll(['ひとつめ。', 'ふたつめ。'], {
      tags: Promise.resolve({ tags: ['[甘えるように]', '[甘えるように]'] }),
      fallback: () => '[甘えるように]',
      firstWaitMs: 1000,
      synth,
      play,
      gapMs: 0,
      verifyTakes: false,
      isAlive: () => alive,
    });
    expect(synth).toHaveBeenCalledTimes(1);
    expect(play).not.toHaveBeenCalled();
  });
});

describe('speakParts', () => {
  test('should play each part once it is written, in order, with the rules tag where none was picked', async () => {
    /** @type {(v: { requests: string[], tags: (string | null)[] }) => void} */
    let second = () => {};
    const synth = vi.fn(async (input) => {
      if (input.endsWith('ひとつめ。')) second({ requests: ['ふたつめ。'], tags: [null] });
      return { pcm: pcm(2), rate: 44100 };
    });
    const play = vi.fn();
    await speakParts(
      [
        Promise.resolve({ requests: ['ひとつめ。'], tags: ['[得意げに]'] }),
        new Promise((resolve) => (second = resolve)),
      ],
      { fallback: () => '[rules]', synth, play, gapMs: 0, verifyTakes: true }
    );
    expect(synth.mock.calls.map((c) => c[0])).toEqual([
      '[得意げに]ひとつめ。',
      '[rules]ふたつめ。',
    ]);
    expect(play).toHaveBeenCalledTimes(2);
  });

  test('should retry a cut take like the plain path', async () => {
    const synth = vi
      .fn()
      .mockResolvedValueOnce({ pcm: pcm(0.1), rate: 44100 })
      .mockResolvedValueOnce({ pcm: pcm(2), rate: 44100 });
    await speakParts([Promise.resolve({ requests: ['ちゃんと読んでね。'], tags: [null] })], {
      fallback: () => null,
      synth,
      play: vi.fn(),
      gapMs: 0,
      verifyTakes: true,
    });
    expect(synth).toHaveBeenCalledTimes(2);
    expect(synth.mock.calls[1][1]).toEqual(expect.any(Number));
  });
});

describe('lazyPlayer', () => {
  test('should start the player on the first write and send leadMs of silence before the audio', () => {
    /** @type {Uint8Array[]} */
    const writes = [];
    const start = vi.fn(() => ({ write: (/** @type {Uint8Array} */ b) => writes.push(b) }));
    const { play, stop } = lazyPlayer(start, 400);
    play(pcm(1), 44100);
    play(pcm(1), 44100);
    stop();
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(44100);
    expect(writes.map((b) => b.length)).toEqual([2 * 44100 * 0.4, 2 * 44100, 2 * 44100]);
    expect(writes[0].every((/** @type {number} */ byte) => byte === 0)).toBe(true);
  });

  test('should send no lead when leadMs is 0', () => {
    /** @type {Uint8Array[]} */
    const writes = [];
    const { play, stop } = lazyPlayer(
      () => ({ write: (/** @type {Uint8Array} */ b) => writes.push(b) }),
      0
    );
    play(pcm(1), 44100);
    stop();
    expect(writes).toHaveLength(1);
  });

  test('should append silence once at the end so the audio device can drain', () => {
    const write = vi.fn();
    const { play, finish } = lazyPlayer(() => ({ write }), 0);
    const ending = pcm(1).fill(1);
    play(ending, 44100);
    finish();
    finish();

    expect(write).toHaveBeenCalledTimes(2);
    const tail = write.mock.calls[1][0];
    expect(tail.length).toBe(pcm(0.5).length);
    expect(tail.every((/** @type {number} */ byte) => byte === 0)).toBe(true);
  });

  test('should skip the final padding if the player has already closed', () => {
    const write = vi.fn();
    const { play, finish, stop } = lazyPlayer(() => ({ write }), 0);
    play(pcm(1), 44100);
    stop();
    finish();

    expect(write).toHaveBeenCalledTimes(1);
  });

  test('should keep sending silence if the next synthesized take is late', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const write = vi.fn();
      const { play, stop } = lazyPlayer(() => ({ write }), 0);
      play(pcm(2).fill(1), 44100);
      await vi.advanceTimersByTimeAsync(1750);
      expect(write).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(750);
      const silence = write.mock.calls.slice(1);
      expect(silence.length).toBeGreaterThan(0);
      expect(
        silence.every(
          ([bytes]) => bytes.length > 0 && bytes.every((/** @type {number} */ byte) => byte === 0)
        )
      ).toBe(true);

      stop();
      await vi.advanceTimersByTimeAsync(500);
      expect(write).toHaveBeenCalledTimes(1 + silence.length);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('packPart', () => {
  test('should join a short request to a neighbour with the same tag or none', () => {
    const part = {
      requests: ['うん。', 'かんたんでしょ？', 'あ'.repeat(30) + '。'],
      tags: ['[優しく]', '[優しく]', null],
    };
    expect(packPart(part, 20, 80)).toEqual({
      requests: [`うん。かんたんでしょ？${'あ'.repeat(30)}。`],
      tags: ['[優しく]'],
    });
  });

  test('should never join requests with different tags, so no take changes tone midway', () => {
    const part = {
      requests: ['ありがと。', 'この返事から切り替えたよ。'],
      tags: ['[からかうように]', '[甘えるように]'],
    };
    expect(packPart(part, 20, 80)).toEqual(part);
  });

  test('should end a sentence with 。 before joining and at the end of a request', () => {
    const part = {
      requests: ['おじさん、ありがと', 'うん', 'またね'],
      tags: [null, null, '[優しく]'],
    };
    expect(packPart(part, 20, 80)).toEqual({
      requests: ['おじさん、ありがと。うん。', 'またね。'],
      tags: [null, '[優しく]'],
    });
  });

  test('should keep a request that already ends in a stop, a comma, or a closing bracket', () => {
    const part = {
      requests: ['すごい！', 'それで、', '「完成」'],
      tags: ['[a]', '[b]', '[c]'],
    };
    expect(packPart(part, 20, 80).requests).toEqual(['すごい！', 'それで、', '「完成」']);
  });

  test('should keep long requests apart and never pass maxChars', () => {
    const long = 'い'.repeat(40) + '。';
    const part = { requests: [long, long, 'うん。'], tags: [null, null, null] };
    expect(packPart(part, 20, 80)).toEqual({
      requests: [long, long + 'うん。'],
      tags: [null, null],
    });
  });

  test('should only add the missing stops when packing is off', () => {
    const part = { requests: ['うん', 'はい。'], tags: [null, null] };
    expect(packPart(part, 0, 80)).toEqual({
      requests: ['うん。', 'はい。'],
      tags: [null, null],
    });
  });

  test('should cap only the first packed chunk when firstMaxChars is set', () => {
    const part = {
      requests: ['あ'.repeat(18) + '。', 'い'.repeat(18) + '。', 'う'.repeat(18) + '。'],
      tags: ['[甘えるように]', '[甘えるように]', '[甘えるように]'],
    };
    expect(packPart(part, 45, 50, 25).requests).toEqual([
      'あ'.repeat(18) + '。',
      'い'.repeat(18) + '。' + 'う'.repeat(18) + '。',
    ]);
  });
});

describe('polishPcm', () => {
  test('should trim excess silence while keeping margin and fade the ends without mutating input', () => {
    const rate = 1000; // 1 sample per ms for easy math
    const samples = new Int16Array(400);
    for (let i = 150; i < 250; i++) samples[i] = 10000;
    const raw = Buffer.from(samples.buffer);
    const out = polishPcm(raw, rate, 10);
    // Speech is [150..249], 30ms margin -> [120..280] = 160 samples = 320 bytes
    expect(out.length).toBe(320);
    expect(out.readInt16LE(0)).toBe(0);
    expect(out.readInt16LE(out.length - 2)).toBe(0);
    expect(raw.readInt16LE(150 * 2)).toBe(10000);
  });
});

describe('heardAll', () => {
  const sent = '[甘えるように]task check がスクリプトで落ちてたの。整形と型の書き方を直したよ。';

  test('should accept a transcript with every sentence end, in kanji or not', () => {
    expect(
      heardAll(sent, 'ダスクチェックがスクリプトで落ちてたの、形と型の書き方を治したよ。')
    ).toBe(true);
  });

  test('should reject a transcript that lost the last sentence', () => {
    expect(heardAll(sent, 'ダスクチェックがスクリプトで落ちてたの。形と型の。')).toBe(false);
  });

  test('should reject a transcript that dropped the opening or middle even when the ending matches', () => {
    expect(
      heardAll('コードのテストをぜんぶ確認して、ちゃんと直しておいたよ。', '直しておいたよ')
    ).toBe(false);
    expect(
      heardCoverage('コードのテストをぜんぶ確認して、ちゃんと直しておいたよ。', '直しておいたよ')
    ).toBeLessThan(0.5);
  });

  test('should need the sentence ends in order', () => {
    expect(heardAll('はじめたの。おわったよ。', 'おわったよ。はじめたの')).toBe(false);
  });

  test('should fold katakana and ignore inline tags', () => {
    expect(
      heardAll('[優しく]がんばったね。[得意げに]すごいでしょ？', 'ガンバッタネ、スゴイデショ')
    ).toBe(true);
  });

  test('should skip non-kana endings when overall coverage is intact, and reject when earlier sentences dropped', () => {
    expect(heardAll('Q4 K Mで19.4 GB。完成。待ってるね。', 'Q4KMで194GB完成待ってるね')).toBe(true);
    expect(heardAll('Q4 K Mで19.4 GB。完成。待ってるね。', '待ってるね')).toBe(false);
  });

  test('should ignore trailing small kana like っ/ぁ at sentence ends that ASR omits', () => {
    expect(
      heardAll(
        '[甘えるように]必要なら通しテストもう一回流すよっ。',
        '必要なら通しテストもう一回流すよ。'
      )
    ).toBe(true);
  });

  test('should reject an empty transcript', () => {
    expect(heardAll('待ってるね。', '')).toBe(false);
  });

  test('should accept short requests when nothing can be checked', () => {
    expect(heardAll('完成。', '')).toBe(true);
  });

  test('should ignore scoped tags and free-form tags in v5 script lines', () => {
    const line = '<whisper>[gentle, breathy]こんばんは、おじさん。</whisper>';
    expect(heardCoverage(line, 'こんばんは、おじさん')).toBe(1);
    expect(heardAll(line, 'こんばんは、おじさん')).toBe(true);
  });
});

describe('speakParts with an ASR check', () => {
  test('should retry a take whose transcript misses a sentence end, then play the good one', async () => {
    const synth = vi.fn(async () => ({ pcm: pcm(3), rate: 44100 }));
    const transcribe = vi
      .fn()
      .mockResolvedValueOnce('形と型の。')
      .mockResolvedValueOnce('形と型の書き方を直したよ。');
    const play = vi.fn();
    const log = vi.fn();
    await speakParts(
      [
        Promise.resolve({
          requests: ['整形と型の書き方を直したよ。'],
          tags: ['[甘えるように]'],
        }),
      ],
      {
        fallback: () => null,
        synth,
        transcribe,
        play,
        gapMs: 0,
        verifyTakes: true,
        log,
      }
    );
    expect(synth).toHaveBeenCalledTimes(2);
    expect(/** @type {any} */ (synth).mock.calls[1][1]).toEqual(expect.any(Number));
    expect(play).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('lost words'));
  });

  test('should play the take when the check gives no answer', async () => {
    const synth = vi.fn(async () => ({ pcm: pcm(3), rate: 44100 }));
    await speakParts([Promise.resolve({ requests: ['直したよ。'], tags: [null] })], {
      fallback: () => null,
      synth,
      transcribe: vi.fn(async () => null),
      play: vi.fn(),
      gapMs: 0,
      verifyTakes: true,
    });
    expect(synth).toHaveBeenCalledTimes(1);
  });

  test('should evaluate the final retry too and play the best take when all fail', async () => {
    const goodish = pcm(3).fill(1);
    const bad = pcm(0.1).fill(2);
    const synth = vi
      .fn()
      .mockResolvedValueOnce({ pcm: goodish, rate: 44100 })
      .mockResolvedValueOnce({ pcm: bad, rate: 44100 })
      .mockResolvedValueOnce({ pcm: bad, rate: 44100 });
    const play = vi.fn();
    await speakParts([Promise.resolve({ requests: ['直したよ。'], tags: [null] })], {
      fallback: () => null,
      synth,
      transcribe: vi.fn(async () => '形と型の'),
      play,
      gapMs: 0,
      verifyTakes: true,
    });
    expect(synth).toHaveBeenCalledTimes(3);
    expect(play).toHaveBeenCalledTimes(1);
    expect(play.mock.calls[0][0]).toBe(goodish);
  });
});

describe('speakParts when a joined take loses words', () => {
  test('should remake it sentence by sentence, keeping the tag, instead of all at once', async () => {
    const synth = vi.fn(async () => ({ pcm: pcm(3), rate: 44100 }));
    const transcribe = vi
      .fn()
      .mockResolvedValueOnce('できたわよ。')
      .mockResolvedValueOnce('できたわよ。')
      .mockResolvedValueOnce('組み込んであるの。');
    const play = vi.fn();
    await speakParts(
      [
        Promise.resolve({
          requests: ['できたわよ。組み込んであるの。'],
          tags: ['[得意げに]'],
        }),
      ],
      {
        fallback: () => null,
        synth,
        transcribe,
        play,
        gapMs: 0,
        verifyTakes: true,
      }
    );
    expect(/** @type {any} */ (synth).mock.calls.map((/** @type {any} */ c) => c[0])).toEqual([
      '[得意げに]できたわよ。組み込んであるの。',
      '[得意げに]できたわよ。',
      '[得意げに]組み込んであるの。',
    ]);
    expect(play).toHaveBeenCalledTimes(2);
  });

  test('should keep a single scoped sentence whole on retry instead of splitting off its closing tag', async () => {
    const synth = vi.fn(async () => ({ pcm: pcm(3), rate: 44100 }));
    const transcribe = vi
      .fn()
      .mockResolvedValueOnce('おやすみ。')
      .mockResolvedValueOnce('おやすみなさい。');
    const play = vi.fn();
    await speakParts(
      [Promise.resolve({ requests: ['<soft>おやすみなさい。</soft>'], tags: ['[囁き]'] })],
      { fallback: () => null, synth, transcribe, play, gapMs: 0, verifyTakes: true }
    );
    expect(/** @type {any} */ (synth).mock.calls.map((/** @type {any} */ c) => c[0])).toEqual([
      '[囁き]<soft>おやすみなさい。</soft>',
      '[囁き]<soft>おやすみなさい。</soft>',
    ]);
    expect(play).toHaveBeenCalledTimes(1);
  });

  test('should close and reopen a scoped tag around each sentence when remaking a joined take', async () => {
    const synth = vi.fn(async () => ({ pcm: pcm(3), rate: 44100 }));
    const transcribe = vi
      .fn()
      .mockResolvedValueOnce('おやすみ。')
      .mockResolvedValueOnce('おやすみ。')
      .mockResolvedValueOnce('いい夢見てね。');
    const play = vi.fn();
    await speakParts(
      [Promise.resolve({ requests: ['<soft>おやすみ。いい夢見てね。</soft>'], tags: ['[囁き]'] })],
      { fallback: () => null, synth, transcribe, play, gapMs: 0, verifyTakes: true }
    );
    expect(/** @type {any} */ (synth).mock.calls.map((/** @type {any} */ c) => c[0])).toEqual([
      '[囁き]<soft>おやすみ。いい夢見てね。</soft>',
      '[囁き]<soft>おやすみ。</soft>',
      '[囁き]<soft>いい夢見てね。</soft>',
    ]);
    expect(play).toHaveBeenCalledTimes(2);
  });
});

describe('synthesize', () => {
  test('should send JSON with an AbortSignal timeout and return PCM plus sample rate', async () => {
    const raw = Buffer.from([1, 2, 3, 4]);
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'x-sample-rate': '24000' }),
      arrayBuffer: async () => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
    }));
    const take = await synthesize(
      8199,
      'echan',
      '[甘えるように]テスト。',
      42,
      5000,
      /** @type {any} */ (fetchImpl)
    );
    expect(take).toEqual({ pcm: raw, rate: 24000 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = /** @type {any} */ (fetchImpl).mock.calls[0];
    expect(url).toBe('http://127.0.0.1:8199/v1/audio/speech');
    expect(init.method).toBe('POST');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init.body)).toEqual({
      input: '[甘えるように]テスト。',
      voice: 'echan',
      response_format: 'pcm',
      seed: 42,
    });
  });

  test('should omit seed when undefined, default rate to 44100, and throw on HTTP error', async () => {
    const fetchOk = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      arrayBuffer: async () => new Uint8Array([9, 8]).buffer,
    }));
    const take = await synthesize(
      8199,
      'echan',
      'テスト。',
      undefined,
      5000,
      /** @type {any} */ (fetchOk)
    );
    expect(take.rate).toBe(44100);
    expect(JSON.parse(/** @type {any} */ (fetchOk).mock.calls[0][1].body)).toEqual({
      input: 'テスト。',
      voice: 'echan',
      response_format: 'pcm',
    });

    const fetchErr = vi.fn(async () => ({
      ok: false,
      status: 503,
      headers: new Headers(),
    }));
    await expect(
      synthesize(8199, 'echan', 'テスト。', undefined, 5000, /** @type {any} */ (fetchErr))
    ).rejects.toThrow('engine HTTP 503');
  });

  test('should put the engine error message in the HTTP error and ignore a non-JSON body', async () => {
    const body = JSON.stringify({
      error: {
        message: 'Irodori-TTS-v5-Small-PDD-4step does not take the option steps; leave it out',
        type: 'invalid_request_error',
        param: 'steps',
        code: 'unsupported_parameter',
      },
    });
    const fetchDetailed = vi.fn(async () => ({
      ok: false,
      status: 400,
      headers: new Headers(),
      text: async () => body,
    }));
    await expect(
      synthesize(8199, 'echan', 'テスト。', undefined, 5000, /** @type {any} */ (fetchDetailed))
    ).rejects.toThrow(
      'engine HTTP 400: Irodori-TTS-v5-Small-PDD-4step does not take the option steps; leave it out'
    );

    const fetchHtml = vi.fn(async () => ({
      ok: false,
      status: 502,
      headers: new Headers(),
      text: async () => '<html>bad gateway</html>',
    }));
    await expect(
      synthesize(8199, 'echan', 'テスト。', undefined, 5000, /** @type {any} */ (fetchHtml))
    ).rejects.toThrow('engine HTTP 502');
  });

  test('should abort when the engine stalls past timeoutMs', async () => {
    const fetchHang = vi.fn(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason));
        })
    );
    await expect(
      synthesize(8199, 'echan', 'テスト。', undefined, 25, /** @type {any} */ (fetchHang))
    ).rejects.toThrow();
  });

  test('should map Drama tags to Irodori emoji, strip unknown tags, and include Irodori options', async () => {
    expect(formatIrodoriInput('[優しく]えらいね。[謎タグ]すごいよ。')).toBe(
      '🫶えらいね。すごいよ。'
    );

    const irodoriCfg = loadConfig('/data/config.json', {
      voiceDir: '/plug',
      read: vi.fn(() =>
        JSON.stringify({
          tts: {
            model: 'irodori-tts',
            irodori: {
              instructions: '甘くてかわいい声。',
              steps: 16,
              speed: 1.05,
            },
          },
        })
      ),
      home: '/home/me',
    });
    expect(speechRequestBody('echan', '[囁き]ないしょだよ。', irodoriCfg, 7)).toEqual({
      input: '👂ないしょだよ。',
      voice: 'echan',
      response_format: 'pcm',
      seed: 7,
      instructions: '甘くてかわいい声。',
      steps: 16,
      speed: 1.05,
    });

    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      arrayBuffer: async () => new Uint8Array([1, 2]).buffer,
    }));
    const take = await synthesize(
      8199,
      'echan',
      '[からかうように]ほらほら。',
      undefined,
      5000,
      /** @type {any} */ (fetchImpl),
      irodoriCfg
    );
    expect(take.rate).toBe(48000);
    expect(JSON.parse(/** @type {any} */ (fetchImpl).mock.calls[0][1].body)).toEqual({
      input: '😏ほらほら。',
      voice: 'echan',
      response_format: 'pcm',
      instructions: '甘くてかわいい声。',
      steps: 16,
      speed: 1.05,
    });
  });
});

describe('formatIrodoriInput on v5', () => {
  /** @param {object} tts */
  const loadTts = (tts) =>
    loadConfig('/data/config.json', {
      voiceDir: '/plug',
      read: vi.fn(() => JSON.stringify({ tts })),
      home: '/home/me',
    });
  const v5 = loadTts({ model: 'irodori-tts-v5' }).irodori;

  test('should send codec_decoder and no steps for a PDD preset', () => {
    const pdd = loadTts({ model: 'irodori-tts-v5-pdd4' });
    expect(speechRequestBody('echan', 'ねえ、おじさん。', pdd, 42)).toEqual({
      input: 'ねえ、おじさん。',
      voice: 'echan',
      response_format: 'pcm',
      seed: 42,
      codec_decoder: 'w768-48k',
    });

    const custom = loadTts({
      model: 'irodori-tts-v5-pdd2',
      irodori: { codecDecoder: 'w384-48k' },
    });
    expect(speechRequestBody('echan', 'ねえ、おじさん。', custom).codec_decoder).toBe('w384-48k');

    const original = loadTts({
      model: 'irodori-tts-v5-pdd4',
      irodori: { codecDecoder: 'original' },
    });
    expect(speechRequestBody('echan', 'ねえ、おじさん。', original).codec_decoder).toBe('original');

    expect(
      speechRequestBody('echan', 'ねえ、おじさん。', loadTts({ model: 'irodori-tts-v5' }))
    ).not.toHaveProperty('codec_decoder');
  });

  test('should withhold steps and the decoder from models that refuse them', () => {
    const pddWithSteps = {
      engine: 'irodori',
      model: 'irodori-tts-v5-pdd4',
      irodori: { ...IRODORI_DEFAULTS, steps: 16, codecDecoder: 'w768-48k' },
    };
    expect(speechRequestBody('echan', 'ねえ、おじさん。', pddWithSteps)).toEqual({
      input: 'ねえ、おじさん。',
      voice: 'echan',
      response_format: 'pcm',
      codec_decoder: 'w768-48k',
    });
    const v5WithDecoder = {
      engine: 'irodori',
      model: 'irodori-tts-v5',
      irodori: { ...IRODORI_DEFAULTS, codecDecoder: 'w384-48k' },
    };
    expect(speechRequestBody('echan', 'ねえ、おじさん。', v5WithDecoder)).not.toHaveProperty(
      'codec_decoder'
    );
  });

  test('should map each plugin tag to its v5 English tag', () => {
    expect(
      formatIrodoriInput(
        '[甘えるように]ねえ。[優しく]えらいね。[からかうように]ほらほら。[呆れたように]はぁ。[心配そうに]大丈夫？[得意げに]当然よね。',
        v5,
        5
      )
    ).toBe(
      '[cutesy tone]ねえ。[gentle]えらいね。[playfully teasing]ほらほら。[playfully exasperated]はぁ。[concerned]大丈夫？[playfully smug]当然よね。'
    );
  });

  test('should whisper only up to the end of that sentence so v5 can start early', () => {
    expect(formatIrodoriInput('[囁き]ないしょだよ。でもね、えらいよ。', v5, 5)).toBe(
      '<whisper>ないしょだよ。</whisper>でもね、えらいよ。'
    );
    expect(formatIrodoriInput('[囁き]ほんとに？！うん。', v5, 5)).toBe(
      '<whisper>ほんとに？！</whisper>うん。'
    );
    expect(formatIrodoriInput('ねえ、[囁き]ここだけの話', v5, 5)).toBe(
      'ねえ、<whisper>ここだけの話</whisper>'
    );
  });

  test('should close a whisper before the next tag so tags never nest', () => {
    expect(formatIrodoriInput('[囁き]ないしょ、[優しく]えらいよ。', v5, 5)).toBe(
      '<whisper>ないしょ、</whisper>[gentle]えらいよ。'
    );
    expect(formatIrodoriInput('[囁き][優しく]えらいよ。', v5, 5)).toBe('[gentle]えらいよ。');
  });

  test('should strip unmapped tags so no tag is read aloud', () => {
    expect(formatIrodoriInput('[謎タグ]すごいよ。[]ね。', v5, 5)).toBe('すごいよ。ね。');
  });

  test('should pass free-form English tags through for script lines', () => {
    expect(
      formatIrodoriInput('[囁き][gentle, breathy]ねえ、聞こえてる？[soft breathy giggle]', v5, 5, {
        freeTags: true,
      })
    ).toBe('<whisper>[gentle, breathy]ねえ、聞こえてる？[soft breathy giggle]</whisper>');
    expect(formatIrodoriInput('[囁き]ねえ、聞こえてる？[soft breathy giggle]', v5, 5)).toBe(
      '<whisper>ねえ、聞こえてる？</whisper>'
    );
    expect(formatIrodoriInput('[Hello]ね。[TODO]ね。[soft]ね。', v5, 5, { freeTags: true })).toBe(
      'ね。ね。[soft]ね。'
    );
  });

  test('should keep literal scoped tags nested inside a mapped scope', () => {
    expect(
      formatIrodoriInput('[囁き]<soft>[gentle, breathy]おやすみなさい。</soft>', v5, 5, {
        freeTags: true,
      })
    ).toBe('<whisper><soft>[gentle, breathy]おやすみなさい。</soft></whisper>');
    expect(
      formatIrodoriInput(
        '<soft>[gentle, breathy]おやすみなさい。[long pause]また明日ね。</soft>',
        v5,
        5,
        { freeTags: true }
      )
    ).toBe('<soft>[gentle, breathy]おやすみなさい。[long pause]また明日ね。</soft>');
  });

  test('should close literal scopes around a mapped scope in order', () => {
    expect(formatIrodoriInput('<soft>[囁き]おやすみ。</soft>', v5, 5)).toBe(
      '<soft><whisper>おやすみ。</whisper></soft>'
    );
    expect(formatIrodoriInput('[囁き]<soft>おやすみ[優しく]ねえ。</soft>', v5, 5)).toBe(
      '<whisper><soft>おやすみ[gentle]ねえ。</soft></whisper>'
    );
    expect(formatIrodoriInput('<soft><slow>[囁き]おやすみ。</slow></soft>', v5, 5)).toBe(
      '<soft><slow><whisper>おやすみ。</whisper></slow></soft>'
    );
    expect(formatIrodoriInput('<soft>[囁き][優しく]ねえ。</soft>', v5, 5)).toBe(
      '<soft>[gentle]ねえ。</soft>'
    );
  });

  test('should pass free-form tags in the request body for a script line', () => {
    const v5Cfg = loadTts({ model: 'irodori-tts-v5' });
    expect(
      speechRequestBody('echan', '[囁き][gentle, breathy]こんばんは。', v5Cfg, undefined, {
        freeTags: true,
      }).input
    ).toBe('<whisper>[gentle, breathy]こんばんは。</whisper>');
    expect(speechRequestBody('echan', '[囁き]こんばんは。', v5Cfg).input).toBe(
      '<whisper>こんばんは。</whisper>'
    );
  });

  test('should keep emoji on v4 even with a tagMap present', () => {
    expect(formatIrodoriInput('[囁き]ないしょだよ。', v5, 4)).toBe('👂ないしょだよ。');
    expect(formatIrodoriInput('[優しく]えらいね。', v5)).toBe('🫶えらいね。');
  });

  test('should take a user tagMap over the defaults, scoping any <tag> value', () => {
    const cfg = loadTts({
      model: 'irodori-tts-v5',
      irodori: {
        tagMap: { '[優しく]': '<soft>', '[得意げに]': '' },
      },
    });
    expect(cfg.irodori.tagMap['[からかうように]']).toBe('[playfully teasing]');
    expect(formatIrodoriInput('[優しく]えらいね。[得意げに]ふふん。', cfg.irodori, 5)).toBe(
      '<soft>えらいね。</soft>ふふん。'
    );
  });

  test('should send v5 tags in the request body for a v5 model and emoji for v4.1', () => {
    const v5Cfg = loadTts({ model: 'irodori-tts-v5-16' });
    expect(speechRequestBody('echan', '[からかうように]ほらほら。', v5Cfg)).toEqual({
      input: '[playfully teasing]ほらほら。',
      voice: 'echan',
      response_format: 'pcm',
      steps: 16,
    });
    const mfCfg = loadTts({ model: 'irodori-tts-mf' });
    expect(speechRequestBody('echan', '[からかうように]ほらほら。', mfCfg).input).toBe(
      '😏ほらほら。'
    );
  });

  test('should keep consecutive scoped tags separate when packing for v5 so later sentences stay whispered', () => {
    const v5Cfg = loadTts({ model: 'irodori-tts-v5' });
    const mfCfg = loadTts({ model: 'irodori-tts-mf' });
    const noPack = scopedTags(v5Cfg);
    expect([...noPack]).toEqual(['[囁き]']);
    expect(scopedTags(mfCfg).size).toBe(0);

    const packed = packPart(
      {
        requests: ['ないしょだよ。', 'ここだけの話だよ。', 'えらいね。', 'すごいね。'],
        tags: ['[囁き]', '[囁き]', '[優しく]', '[優しく]'],
      },
      45,
      50,
      35,
      noPack
    );
    expect(packed).toEqual({
      requests: ['ないしょだよ。', 'ここだけの話だよ。', 'えらいね。すごいね。'],
      tags: ['[囁き]', '[囁き]', '[優しく]'],
    });
    expect(
      packed.requests.map(
        (r, i) => speechRequestBody('echan', `${packed.tags[i]}${r}`, v5Cfg).input
      )
    ).toEqual([
      '<whisper>ないしょだよ。</whisper>',
      '<whisper>ここだけの話だよ。</whisper>',
      '[gentle]えらいね。すごいね。',
    ]);
  });
});

describe('sayLine', () => {
  const config = loadConfig('/data/config.json', {
    voiceDir: '/plug',
    read: vi.fn(() => '{}'),
    home: '/home/me',
  });

  test('should take a known leading tag and split the text like a reply', () => {
    expect(sayLine('[囁き]しーっ……お耳を貸してね。', config)).toEqual({
      ok: true,
      requests: ['しーっ……お耳を貸してね。'],
      tag: '[囁き]',
    });
    expect(sayLine('おはよう。', config)).toEqual({
      ok: true,
      requests: ['おはよう。'],
      tag: null,
    });
  });

  test('should refuse an unknown tag with the tag list, and empty text', () => {
    const unknown = sayLine('[ねむい]ねえ。', config);
    expect(unknown).toMatchObject({ ok: false, error: 'unknown voice tag [ねむい]' });
    expect(!unknown.ok && unknown.fix).toContain('use one of:');
    expect(!unknown.ok && unknown.fix).toContain('[囁き]');
    expect(sayLine('[囁き]', config)).toMatchObject({ ok: false, error: 'nothing to speak' });
  });

  test('should keep the tag map tags when style is disabled', () => {
    const noStyle = { ...config, style: null };
    expect(sayLine('[囁き]ねえ。', noStyle)).toMatchObject({ ok: true, tag: '[囁き]' });
    expect(sayLine('[ねむい]ねえ。', noStyle)).toMatchObject({ ok: false });
  });

  test('checks tags against the active Irodori version', () => {
    const v4 = loadConfig('/unused', {
      read: () =>
        JSON.stringify({
          tts: {
            model: 'irodori-tts',
            style: null,
            irodori: {
              tagEmoji: { '[追加]': '😊' },
              tagMap: { '[別]': '[other]', '[優しく]': '' },
            },
          },
        }),
    });
    expect(sayLine('[追加]ねえ。', v4)).toMatchObject({ ok: true, tag: '[追加]' });
    expect(sayLine('[別]ねえ。', v4)).toMatchObject({ ok: false });
    expect(sayLine('　[別]ねえ。', v4)).toMatchObject({ ok: false });
    expect(sayLine('[優しく]Hello.', { ...v4, model: 'irodori-tts-v5' })).toMatchObject({
      ok: false,
    });
  });

  test('keeps countdowns and mixed language lines in a script', () => {
    expect(sayLine('始めるよ。3、2、1。Go! おやすみ。', config)).toMatchObject({
      requests: ['始めるよ。', '3、2、1。', 'Go!', 'おやすみ。'],
    });
    expect(sayLine('3、2、1。', config)).toMatchObject({ requests: ['3、2、1。'] });
  });

  test.each(['3. 2. 1.', '3.\n2.\n1.'])('preserves dotted counts in %j', (text) => {
    expect(sayLine(text, config)).toMatchObject({ requests: ['3.', '2.', '1.'] });
  });

  test('reapplies v5 scopes inside quotes and after unspaced ASCII stops', () => {
    /** @type {typeof config} */
    const v5 = { ...config, engine: 'irodori', model: 'irodori-tts-v5' };
    const line = sayLine('[囁き]「こんにちは。ねえ?まだ起きてる!?」', v5);
    expect(line.ok).toBe(true);
    if (!line.ok) return;
    expect(line.requests.map((s) => formatIrodoriInput(line.tag + s, v5.irodori, 5))).toEqual([
      '<whisper>「こんにちは。</whisper>',
      '<whisper>ねえ?</whisper>',
      '<whisper>まだ起きてる!?</whisper>」',
    ]);
  });

  test('should speak the whole line past the reply-length cap', () => {
    const long = 'おじさん、だいすきだよ。'.repeat(60);
    expect(long.length).toBeGreaterThan(config.maxChars);
    const parsed = sayLine(`[囁き]${long}`, config);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.requests.length).toBe(60);
    expect(parsed.requests.join('')).toBe(long);
  });

  test('accepts v5 free-form tags and keeps them and scoped tags in the line', () => {
    /** @type {typeof config} */
    const v5 = loadConfig('/unused', {
      read: vi.fn(() => JSON.stringify({ tts: { model: 'irodori-tts-v5' } })),
      home: '/home/me',
    });
    expect(sayLine('[gentle, breathy]ねえ、聞こえてる？', v5)).toEqual({
      ok: true,
      requests: ['[gentle, breathy]ねえ、聞こえてる？'],
      tag: null,
    });
    expect(
      sayLine('[囁き][gentle, intimate]こんばんは。[soft inhale]よく頑張ったね。', v5)
    ).toEqual({
      ok: true,
      requests: ['[gentle, intimate]こんばんは。', '[soft inhale]よく頑張ったね。'],
      tag: '[囁き]',
    });
    expect(sayLine('[囁き][hmph]ねえ。', v5)).toMatchObject({
      requests: ['[hmph]ねえ。'],
    });
    // Engines without v5 tags refuse an English leading tag.
    expect(sayLine('[gentle, breathy]ねえ。', config)).toMatchObject({ ok: false });
  });

  test('keeps parenthesized speech after native tags and still cleans up Markdown', () => {
    const v5 = { ...config, engine: /** @type {const} */ ('irodori'), model: 'irodori-tts-v5' };
    expect(sayLine('[soft inhale](Are you awake?)', v5)).toMatchObject({
      requests: ['[soft inhale](Are you awake?)'],
    });
    expect(sayLine('[囁き]ねえ![吐息](聞こえる？)', config)).toMatchObject({
      requests: ['ねえ![吐息](聞こえる？)'],
    });
    expect(sayLine('見てね。[link](https://example.com)だよ。![図](image.png)', v5)).toMatchObject({
      requests: ['見てね。', 'linkだよ。'],
    });
  });

  test.each(['10:30だよ。', '3.14', '12/25', 'Note: wait'])(
    'preserves parenthesized dialogue containing %s after a sound',
    (words) => {
      const v5 = { ...config, engine: /** @type {const} */ ('irodori'), model: 'irodori-tts-v5' };
      const line = `[soft inhale](${words})`;
      expect(sayLine(line, v5)).toMatchObject({ requests: [line] });
    }
  );

  test('keeps a leading v5 sound at its original position across sentences', () => {
    const v5 = { ...config, engine: /** @type {const} */ ('irodori'), model: 'irodori-tts-v5' };
    expect(sayLine('[soft breathy giggle]<soft>ねえ？聞こえる？</soft>', v5)).toEqual({
      ok: true,
      tag: null,
      requests: ['[soft breathy giggle]<soft>ねえ？</soft>', '<soft>聞こえる？</soft>'],
    });
    expect(sayLine('[gentle]', v5)).toMatchObject({ ok: false, error: 'nothing to speak' });
  });

  test('accepts native Drama tags at the start without repeating them as voice tags', () => {
    expect(sayLine('[驚いて]本当に？[明るく]それは楽しみだね。', config)).toEqual({
      ok: true,
      tag: null,
      requests: ['[驚いて]本当に？', '[明るく]それは楽しみだね。'],
    });
    expect(sayLine('[吐息]おはよう。またね。', config)).toMatchObject({
      tag: null,
      requests: ['[吐息]おはよう。', 'またね。'],
    });
    expect(
      sayLine('[吐息]おはよう。', { ...config, engine: 'irodori', model: 'irodori-tts-v5' })
    ).toMatchObject({ ok: false });
  });

  test('balances scoped tags per sentence and keeps trailing event tags with their sentence', () => {
    /** @type {typeof config} */
    const v5 = loadConfig('/unused', {
      read: vi.fn(() => JSON.stringify({ tts: { model: 'irodori-tts-v5' } })),
      home: '/home/me',
    });
    expect(sayLine('<soft>[gentle, breathy]おやすみなさい。また明日ね。</soft>', v5)).toEqual({
      ok: true,
      requests: ['<soft>[gentle, breathy]おやすみなさい。</soft>', '<soft>また明日ね。</soft>'],
      tag: null,
    });
    expect(sayLine('[囁き]<soft>おやすみなさい。また明日ね。</soft>', v5)).toEqual({
      ok: true,
      requests: ['<soft>おやすみなさい。</soft>', '<soft>また明日ね。</soft>'],
      tag: '[囁き]',
    });
    expect(sayLine('[囁き]こんばんは。[soft breathy giggle]', v5)).toEqual({
      ok: true,
      requests: ['こんばんは。[soft breathy giggle]'],
      tag: '[囁き]',
    });
    expect(sayLine('[囁き]<emphasis>とくべつ</emphasis>な夜だよ。', v5)).toEqual({
      ok: true,
      requests: ['<emphasis>とくべつ</emphasis>な夜だよ。'],
      tag: '[囁き]',
    });
    expect(sayLine('<soft><slow>おやすみなさい。また明日ね。</slow></soft>', v5)).toEqual({
      ok: true,
      requests: [
        '<soft><slow>おやすみなさい。</slow></soft>',
        '<soft><slow>また明日ね。</slow></soft>',
      ],
      tag: null,
    });
    expect(sayLine('<soft>おやすみなさい。</soft></soft>', v5)).toEqual({
      ok: true,
      requests: ['<soft>おやすみなさい。</soft>'],
      tag: null,
    });
  });

  test('keeps inline Drama-3-Japanese tags in the line and sends them unchanged', () => {
    expect(sayLine('[囁き]こんばんは。[吐息]今日も頑張ったね。', config)).toEqual({
      ok: true,
      requests: ['こんばんは。', '[吐息]今日も頑張ったね。'],
      tag: '[囁き]',
    });
    expect(speechRequestBody('echan', '[囁き][吐息]こんばんは。', config).input).toBe(
      '[囁き][吐息]こんばんは。'
    );
  });

  test('strips scoped tag markers on engines without v5 tags but keeps their words', () => {
    expect(sayLine('<soft>おやすみなさい。</soft>', config)).toMatchObject({
      ok: true,
      requests: ['おやすみなさい。'],
    });
  });
});

describe('displayLine', () => {
  test('keeps the leading tag for the cue and drops the other tags from the bubble', () => {
    expect(displayLine('[囁き][gentle, intimate]こんばんは。[soft inhale]', '[囁き]')).toBe(
      '[囁き]こんばんは。'
    );
    expect(displayLine('こんばんは。[soft breathy giggle]', null)).toBe('こんばんは。');
    expect(displayLine('[gentle, breathy]こんばんは。', '[gentle, breathy]')).toBe(
      '[gentle, breathy]こんばんは。'
    );
    expect(displayLine('[囁き]<soft>おやすみなさい。</soft>', '[囁き]')).toBe(
      '[囁き]おやすみなさい。'
    );
    expect(displayLine('<soft>[gentle]おやすみなさい。</soft>', null)).toBe('おやすみなさい。');
  });

  test('strips a bracket tag that starts a later sentence when the line has no leading tag', () => {
    expect(displayLine('[優しく]ねえ。', null)).toBe('ねえ。');
    expect(displayLine('[囁き][gentle]こんばんは。', null)).toBe('こんばんは。');
  });
});

describe('shouldUseSpoken', () => {
  const baseCfg = loadConfig('/data/config.json', {
    voiceDir: '/plug',
    read: vi.fn(() => '{}'),
    home: '/home/me',
  });

  test('should keep short replies and progress notes on the fast path when jev is true', () => {
    expect(shouldUseSpoken({ reply: 'テストだよ。' }, ['テストだよ。'], baseCfg)).toBe(false);
    expect(
      shouldUseSpoken({ reply: 'あ'.repeat(250), progress: true }, ['あ'.repeat(250)], baseCfg)
    ).toBe(false);
    expect(shouldUseSpoken({ reply: 'あ'.repeat(250) }, ['あ'.repeat(250)], baseCfg)).toBe(true);
  });

  test('should rewrite short replies and progress notes when jev is false', () => {
    const offCfg = { ...baseCfg, jev: false };
    expect(
      shouldUseSpoken(
        { reply: 'utils/plugins/hooks.js に cli を追加するよ！' },
        ['に cli を追加するよ！'],
        offCfg
      )
    ).toBe(true);
    expect(shouldUseSpoken({ reply: '進捗だよ。', progress: true }, ['進捗だよ。'], offCfg)).toBe(
      true
    );
    expect(
      shouldUseSpoken({ reply: '進捗だよ。', progress: true }, ['進捗だよ。'], {
        ...offCfg,
        speak: 'full',
      })
    ).toBe(false);
    expect(shouldUseSpoken({ progress: true }, ['進捗だよ。'], offCfg)).toBe(false);
  });
});
