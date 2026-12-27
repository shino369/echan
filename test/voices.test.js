import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fetchedModels, readCatalog, voiceChoices, voiceCodec } from '../src/main/voices.js';
import { fresh } from './support.js';

/** A GGUF v3 header whose first key is general.architecture = [arch]. */
function gguf(/** @type {string} */ arch, key = 'general.architecture', type = 8) {
  const str = (/** @type {string} */ t) => {
    const b = Buffer.from(t);
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(b.length));
    return Buffer.concat([len, b]);
  };
  const head = Buffer.alloc(24);
  head.write('GGUF', 0);
  head.writeUInt32LE(3, 4);
  head.writeBigUInt64LE(0n, 8);
  head.writeBigUInt64LE(1n, 16);
  const t = Buffer.alloc(4);
  t.writeUInt32LE(type);
  return Buffer.concat([head, str(key), t, str(arch)]);
}

/** @param {string} name @param {string} type @param {Record<string, boolean>} fetched */
const entry = (name, type, fetched) => ({
  name,
  type,
  files: Object.entries(fetched).map(([t, f]) => ({ type: t, fetched: f })),
});

const catalog = {
  models: [
    entry('irodori-tts-v5', 'f16', { f16: true, q8_0: false }),
    entry('irodori-tts-mf', 'f16', { f16: false, q8_0: true }),
    entry('irodori-tts', 'f16', { f16: false }),
  ],
};

describe('fetchedModels', () => {
  it('names catalog models whose default or named type is fetched', () => {
    const names = fetchedModels(catalog);
    expect(names.has('irodori-tts-v5')).toBe(true);
    expect(names.has('irodori-tts-mf')).toBe(false);
    expect(names.has('irodori-tts-mf:q8_0')).toBe(true);
    expect(names.has('irodori-tts-v5:q8_0')).toBe(false);
    expect(names.has('irodori-tts')).toBe(false);
  });

  it('skips malformed model and file entries without losing valid Japanese choices', () => {
    const models = [
      null,
      {},
      { name: 'bad', files: {} },
      { name: 'bad', files: [null, { type: 'f16', fetched: 'false' }] },
      ...catalog.models,
    ];
    expect(fetchedModels({ models })).toEqual(fetchedModels(catalog));
    expect(fetchedModels({ models: [null] }).size).toBe(0);
  });

  it('is empty without a catalog', () => {
    expect(fetchedModels(null).size).toBe(0);
    expect(fetchedModels({ models: 'odd' }).size).toBe(0);
    expect(fetchedModels({ models: [{ name: 'x' }] }).size).toBe(0);
  });
});

describe('voiceChoices', () => {
  const config = {
    model: 'irodori-tts-v5',
    engine: 'irodori',
    irodori: { steps: 40 },
    voice: 'echan-calm',
  };

  it.each([
    ['en', ['KittenTTS 2', 'Drama 3'], ['Sweet Soft', 'Night Train']],
    ['zh', ['VoxCPM2'], ['Sugar', 'Air']],
  ])(
    'uses fixed %s speech and whisper choices even with Japanese models installed',
    (language, models, voices) => {
      const scan = vi.fn(() => ['anan.voice.gguf']);
      const choices = voiceChoices({
        config: { ...config, language: /** @type {'en'|'zh'} */ (language) },
        catalog,
        voiceDir: '/v',
        exists: () => true,
        voiceFiles: scan,
        userVoiceFiles: scan,
      });
      expect(choices.models.map((m) => m.name)).toEqual(models);
      expect(choices.voices.map((v) => v.name)).toEqual(voices);
      expect(scan).not.toHaveBeenCalled();
    }
  );

  it('lists installed model presets and voices with a file for the engine', () => {
    const exists = (/** @type {string} */ f) =>
      f.endsWith('echan-calm-irodori.voice.gguf') || f.endsWith('Q4_K.gguf');
    const { models, voices } = voiceChoices({ config, catalog, voiceDir: '/v', exists });
    expect(models.map((m) => m.name)).toEqual([
      'drama-3-ja',
      'irodori-tts-v5',
      'irodori-tts-v5-16',
    ]);
    expect(models.filter((m) => m.active).map((m) => m.name)).toEqual(['irodori-tts-v5']);
    expect(models[1].summary).toMatch(/v5/);
    expect(voices).toEqual([{ name: 'echan-calm', summary: expect.any(String), active: true }]);
  });

  it('marks the steps preset that matches, and checks none for a model outside the presets', () => {
    const exists = () => false;
    const steps16 = { ...config, irodori: { steps: 16 } };
    const { models, voices } = voiceChoices({ config: steps16, catalog, voiceDir: '/v', exists });
    expect(models.filter((m) => m.active).map((m) => m.name)).toEqual(['irodori-tts-v5-16']);
    expect(voices).toEqual([]);
    const drama = { model: '~/m.gguf', engine: 'drama', voice: 'echan' };
    const forDrama = voiceChoices({ config: drama, catalog, voiceDir: '/v', exists }).models;
    expect(forDrama.map((m) => [m.name, m.active])).toEqual([
      ['irodori-tts-v5', false],
      ['irodori-tts-v5-16', false],
    ]);
    const custom = { ...config, model: '/m/own.gguf' };
    expect(voiceChoices({ config: custom, catalog: null, voiceDir: '/v', exists }).models).toEqual(
      []
    );
  });
});

describe('readCatalog', () => {
  it('parses speech models --json, or gives null on failure', async () => {
    /** @type {string[][]} */
    const calls = [];
    const ok = await readCatalog('/bin/speech', async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { stdout: '{"models":[]}' };
    });
    expect(ok).toEqual({ models: [] });
    expect(calls).toEqual([['/bin/speech', 'models', '--json']]);
    expect(await readCatalog('/bin/speech', async () => ({ stdout: 'nope' }))).toBeNull();
    expect(
      await readCatalog('/bin/speech', async () => {
        throw new Error('missing');
      })
    ).toBeNull();
  });
});

describe('voiceCodec', () => {
  it('reads the codec from a voice file header, or null', () => {
    const dir = fresh();
    /** @type {[string, Buffer | string, string | null][]} */
    const cases = [
      ['irodori', gguf('irodori-tts-voice'), 'irodori'],
      ['drama', gguf('drama3-voice'), 'drama'],
      ['other', gguf('qwen3-tts-voice'), null],
      ['key', gguf('drama3-voice', 'general.name'), null],
      ['type', gguf('drama3-voice', 'general.architecture', 4), null],
      ['short', 'GGUF', null],
      ['nokey', Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(20)]), null],
      [
        'longkey',
        Buffer.concat([gguf('x').subarray(0, 24), Buffer.from([255, 0, 0, 0, 0, 0, 0, 0])]),
        null,
      ],
      ['notype', gguf('drama3-voice').subarray(0, 24 + 8 + 20 + 2), null],
      ['novalue', gguf('drama3-voice').subarray(0, 24 + 8 + 20 + 4 + 8 + 3), null],
      ['text', 'not a gguf file at all, just words', null],
    ];
    for (const [name, data, codec] of cases) {
      const file = path.join(dir, `${name}.voice.gguf`);
      writeFileSync(file, data);
      expect(voiceCodec(file), name).toBe(codec);
    }
    expect(voiceCodec(path.join(dir, 'missing.voice.gguf'))).toBeNull();
  });
});

describe('own voices', () => {
  it('lists voices/ files of the current codec after the presets, and marks the active one', () => {
    const config = {
      model: 'irodori-tts-v5',
      engine: 'irodori',
      irodori: { steps: 40 },
      voice: 'mine',
      voiceFile: '/v/voices/mine.voice.gguf',
    };
    const codecs = /** @type {Record<string, string>} */ ({
      'mine.voice.gguf': 'irodori',
      'old.voice.gguf': 'drama',
      'echan-irodori.voice.gguf': 'irodori',
      '.hidden.voice.gguf': 'irodori',
    });
    const { voices } = voiceChoices({
      config,
      catalog: null,
      voiceDir: '/v',
      exists: (f) => f.endsWith('echan-irodori.voice.gguf'),
      voiceFiles: () => [...Object.keys(codecs), 'notes.txt', '.hidden.voice.gguf'],
      codecOf: (f) => codecs[path.basename(f)] ?? null,
    });
    expect(voices).toEqual([
      { name: 'echan', summary: expect.any(String), active: false },
      { name: 'mine', summary: 'your voice (voices/mine.voice.gguf)', active: true },
    ]);
  });

  it('lists imported voices from the models folder and marks the active absolute path', () => {
    const dir = fresh();
    const config = {
      model: 'irodori-tts-v5',
      engine: 'irodori',
      irodori: { steps: 40 },
      voice: 'lib',
      voiceFile: path.join(dir, 'models', 'voices', 'lib.voice.gguf'),
    };
    const codecs = /** @type {Record<string, string>} */ ({
      'lib.voice.gguf': 'irodori',
      'old.voice.gguf': 'drama',
      'mine.voice.gguf': 'irodori',
      'echan-irodori.voice.gguf': 'irodori',
    });
    const { voices } = voiceChoices({
      config,
      catalog: null,
      voiceDir: '/v',
      exists: (f) => f.endsWith('echan-irodori.voice.gguf'),
      voiceFiles: () => ['mine.voice.gguf', 'echan-irodori.voice.gguf'],
      userVoicesDir: path.join(dir, 'models', 'voices'),
      userVoiceFiles: () => ['lib.voice.gguf', 'old.voice.gguf', 'mine.voice.gguf', 'notes.txt'],
      codecOf: (f) => codecs[path.basename(f)] ?? null,
    });
    expect(voices).toEqual([
      { name: 'echan', summary: expect.any(String), active: false },
      { name: 'mine', summary: 'your voice (voices/mine.voice.gguf)', active: false },
      { name: 'lib', summary: 'your voice (models/voices/lib.voice.gguf)', active: true },
    ]);
  });

  it('does not let a wrong-codec voices/ file hide a matching models/voices file', () => {
    const config = {
      model: 'irodori-tts-v5',
      engine: 'irodori',
      irodori: { steps: 40 },
      voice: 'mine',
      voiceFile: '/v/models/voices/mine.voice.gguf',
    };
    const codecs = /** @type {Record<string, string>} */ ({
      'voices/mine.voice.gguf': 'drama',
      'models/voices/mine.voice.gguf': 'irodori',
    });
    const { voices } = voiceChoices({
      config,
      catalog: null,
      voiceDir: '/v',
      exists: () => false,
      voiceFiles: () => ['mine.voice.gguf'],
      userVoicesDir: '/v/models/voices',
      userVoiceFiles: () => ['mine.voice.gguf'],
      codecOf: (f) => codecs[f.replaceAll('\\', '/').replace(/^.*\/v\//, '')] ?? null,
    });
    expect(voices).toEqual([
      { name: 'mine', summary: 'your voice (models/voices/mine.voice.gguf)', active: true },
    ]);
  });

  it('skips preset-name collisions case-insensitively and checks the active preset path', () => {
    const config = {
      model: 'irodori-tts-v5',
      engine: 'irodori',
      irodori: { steps: 40 },
      voice: 'echan',
      voiceFile: '/v/voices/mine.voice.gguf',
    };
    const codecs = /** @type {Record<string, string>} */ ({
      'echan-irodori.voice.gguf': 'irodori',
      'Echan.voice.gguf': 'irodori',
      'Echan-calm.voice.gguf': 'irodori',
      'mine.voice.gguf': 'irodori',
      'lib.voice.gguf': 'irodori',
    });
    const { voices } = voiceChoices({
      config,
      catalog: null,
      voiceDir: '/v',
      exists: (f) => f.endsWith('echan-irodori.voice.gguf'),
      voiceFiles: () => ['echan-irodori.voice.gguf', 'Echan.voice.gguf', 'mine.voice.gguf'],
      userVoicesDir: '/v/models/voices',
      userVoiceFiles: () => ['Echan.voice.gguf', 'lib.voice.gguf', 'Echan-calm.voice.gguf'],
      codecOf: (f) => codecs[path.basename(f)] ?? null,
    });
    expect(voices).toEqual([
      { name: 'echan', summary: expect.any(String), active: false },
      { name: 'mine', summary: 'your voice (voices/mine.voice.gguf)', active: true },
      { name: 'lib', summary: 'your voice (models/voices/lib.voice.gguf)', active: false },
    ]);
  });
});
