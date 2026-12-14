import { describe, expect, it } from 'vitest';
import { fetchedModels, readCatalog, voiceChoices } from '../src/main/voices.js';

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
