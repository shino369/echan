import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
  irodoriVersion,
  isPddModel,
  loadConfig,
  MODEL_PRESETS,
  resolveModelPreset,
  VOICE_PRESETS,
} from '../../src/voice/config.js';

/** @param {object} raw */
const load = (raw) =>
  loadConfig('/data/config.json', {
    voiceDir: '/plug',
    read: vi.fn(() => JSON.stringify(raw)),
    home: '/home/me',
  });

describe('unified config loading', () => {
  test('reads synthesis settings from tts and progress enabled strictly from top-level boolean', () => {
    const cfg = load({
      voice: true,
      avatar: true,
      bubble: false,
      progress: true,
      tts: {
        model: 'irodori-tts-v5',
        voice: 'echan-calm',
        progress: { enabled: false, cooldownMs: 2500, maxChars: 120 },
      },
    });
    expect(cfg.model).toBe('irodori-tts-v5');
    expect(cfg.engine).toBe('irodori');
    expect(cfg.irodori.steps).toBe(40);
    expect(cfg.voice).toBe('echan-calm');
    expect(cfg.voiceFile).toBe(path.join('/plug', 'voices/echan-calm-irodori.voice.gguf'));
    expect(cfg.progress).toEqual({
      enabled: true,
      cooldownMs: 2500,
      skipWhilePlaying: true,
      maxChars: 120,
    });
  });

  test('ignores top-level boolean voice as speaker name and defaults progress.enabled to false', () => {
    const cfg = load({
      voice: true,
      tts: { progress: { enabled: true, cooldownMs: 1000 } },
    });
    expect(cfg.voice).toBe('echan');
    expect(cfg.progress.enabled).toBe(false);
    expect(cfg.progress.cooldownMs).toBe(1000);
  });
});

describe('Irodori-TTS v5 presets', () => {
  test('should run v5 at 40 steps by default and 16 steps as the faster preset', () => {
    expect(resolveModelPreset('irodori-tts-v5')).toEqual({
      preset: 'irodori-tts-v5',
      model: 'irodori-tts-v5',
      engine: 'irodori',
      steps: 40,
      codecDecoder: null,
    });
    expect(resolveModelPreset('IRODORI-TTS-V5-16')).toEqual({
      preset: 'irodori-tts-v5-16',
      model: 'irodori-tts-v5',
      engine: 'irodori',
      steps: 16,
      codecDecoder: null,
    });
    expect(MODEL_PRESETS['irodori-tts-v5'].summary).toMatch(/v5/);
  });

  test('should load a v5 preset with its steps and the Irodori voice file', () => {
    const cfg = load({ tts: { model: 'irodori-tts-v5' } });
    expect(cfg.model).toBe('irodori-tts-v5');
    expect(cfg.engine).toBe('irodori');
    expect(cfg.irodori.steps).toBe(40);
    expect(cfg.voiceFile).toBe(path.join('/plug', 'voices/echan-irodori.voice.gguf'));
  });

  test('should keep the v4.1 presets as they are', () => {
    expect(resolveModelPreset('irodori-tts-mf').model).toBe('irodori-tts-mf');
    expect(resolveModelPreset('irodori-tts-40')).toMatchObject({
      model: 'irodori-tts',
      steps: 40,
    });
  });
});

describe('Irodori-TTS v5 PDD presets', () => {
  test('should offer PDD4 and PDD2 with no steps and the w768-48k decoder by default', () => {
    expect(resolveModelPreset('irodori-tts-v5-pdd4')).toEqual({
      preset: 'irodori-tts-v5-pdd4',
      model: 'irodori-tts-v5-pdd4',
      engine: 'irodori',
      steps: null,
      codecDecoder: 'w768-48k',
    });
    expect(resolveModelPreset('irodori-tts-v5-pdd2')).toEqual({
      preset: 'irodori-tts-v5-pdd2',
      model: 'irodori-tts-v5-pdd2',
      engine: 'irodori',
      steps: null,
      codecDecoder: 'w768-48k',
    });
    for (const summary of [
      MODEL_PRESETS['irodori-tts-v5-pdd4'].summary,
      MODEL_PRESETS['irodori-tts-v5-pdd2'].summary,
    ]) {
      expect(summary).toMatch(/PDD/);
      expect(summary).toMatch(/0\.19\.0/);
    }
  });

  test('should load a PDD preset without steps and with its decoder, letting config override it', () => {
    const cfg = load({ tts: { model: 'irodori-tts-v5-pdd4' } });
    expect(cfg.model).toBe('irodori-tts-v5-pdd4');
    expect(cfg.engine).toBe('irodori');
    expect(cfg.irodori.steps).toBeNull();
    expect(cfg.irodori.codecDecoder).toBe('w768-48k');
    expect(cfg.voiceFile).toBe(path.join('/plug', 'voices/echan-irodori.voice.gguf'));

    const custom = load({
      tts: { model: 'irodori-tts-v5-pdd2', irodori: { codecDecoder: 'w384-48k' } },
    });
    expect(custom.irodori.codecDecoder).toBe('w384-48k');

    const cleared = load({
      tts: { model: 'irodori-tts-v5-pdd4', irodori: { codecDecoder: null } },
    });
    expect(cleared.irodori.codecDecoder).toBeNull();

    const typo = load({
      tts: { model: 'irodori-tts-v5-pdd4', irodori: { codecDecoder: 'w384' } },
    });
    expect(typo.irodori.codecDecoder).toBe('w768-48k');

    expect(
      load({ tts: { model: 'irodori-tts-v5-pdd4', irodori: { steps: 16 } } }).irodori.steps
    ).toBeNull();
    expect(
      load({ tts: { model: 'irodori-tts-v5', irodori: { codecDecoder: 'w384-48k' } } }).irodori
        .codecDecoder
    ).toBeNull();
    const drama = load({
      tts: { model: '~/Models/drama-pdd.gguf', irodori: { codecDecoder: 'w384-48k' } },
    });
    expect(drama.engine).toBe('drama');
    expect(drama.irodori.codecDecoder).toBeNull();
  });

  test('should recognize PDD models by name', () => {
    expect(isPddModel('irodori-tts-v5-pdd4')).toBe(true);
    expect(isPddModel('irodori-tts-v5-pdd2:q4_k')).toBe(true);
    expect(isPddModel('/m/Irodori-TTS-1.3B-PDD-4step-v5-Q8_0.gguf')).toBe(true);
    expect(isPddModel('irodori-tts-v5')).toBe(false);
    expect(isPddModel('irodori-tts-v5-mf')).toBe(false);
  });
});

describe('irodoriVersion', () => {
  test('should return 5 for a v5 catalog name, quant, or local file', () => {
    expect(irodoriVersion('irodori-tts-v5')).toBe(5);
    expect(irodoriVersion('irodori-tts-v5:q4_k')).toBe(5);
    expect(irodoriVersion('/models/Irodori-TTS-500M-V5-F16.gguf')).toBe(5);
  });

  test('should return 4 for v4.1 and v4 models', () => {
    expect(irodoriVersion('irodori-tts-mf')).toBe(4);
    expect(irodoriVersion('irodori-tts')).toBe(4);
    expect(irodoriVersion('irodori-tts-large')).toBe(4);
    expect(irodoriVersion('/models/Irodori-TTS-859M-v4.1-F16.gguf')).toBe(4);
  });

  test('should look only at the file name, not the folders above it', () => {
    expect(irodoriVersion('/data/v5/Irodori-TTS-859M-v4.1-F16.gguf')).toBe(4);
  });
});

describe('voice presets', () => {
  /** @param {object} tts */
  const loadTts = (tts) => load({ tts });

  test('should keep echan on its current files for every engine', () => {
    expect(VOICE_PRESETS.echan).toMatchObject({
      drama: 'voices/echan.voice.gguf',
      irodori: 'voices/echan-irodori.voice.gguf',
    });
    expect(loadTts({}).voiceFile).toBe(path.join('/plug', 'voices/echan.voice.gguf'));
    expect(loadTts({ model: 'irodori-tts-mf' }).voiceFile).toBe(
      path.join('/plug', 'voices/echan-irodori.voice.gguf')
    );
  });

  test('should pick the echan-calm file that matches the engine', () => {
    const drama = loadTts({ voice: 'echan-calm' });
    expect(drama.voice).toBe('echan-calm');
    expect(drama.voiceFile).toBe(path.join('/plug', 'voices/echan-calm.voice.gguf'));
    for (const model of ['irodori-tts-mf', 'irodori-tts-v5']) {
      expect(loadTts({ voice: 'echan-calm', model }).voiceFile).toBe(
        path.join('/plug', 'voices/echan-calm-irodori.voice.gguf')
      );
    }
  });

  test('should let an explicit voiceFile win over the preset', () => {
    expect(loadTts({ voice: 'echan-calm', voiceFile: '~/my.voice.gguf' }).voiceFile).toBe(
      path.join('/home/me', 'my.voice.gguf')
    );
  });

  test('should match a built-in voice preset name regardless of case or surrounding spaces', () => {
    expect(loadTts({ voice: ' Echan-Calm ' }).voiceFile).toBe(
      path.join('/plug', 'voices/echan-calm.voice.gguf')
    );
    expect(loadTts({ voice: 'ECHAN-CALM', model: 'irodori-tts-v5' }).voiceFile).toBe(
      path.join('/plug', 'voices/echan-calm-irodori.voice.gguf')
    );
  });

  test('should keep the per-engine default file for a voice name that is not a preset', () => {
    expect(loadTts({ voice: 'mine', model: 'irodori-tts-mf' }).voiceFile).toBe(
      path.join('/plug', 'voices/echan-irodori.voice.gguf')
    );
    expect(loadTts({ voice: 'toString' }).voiceFile).toBe(
      path.join('/plug', 'voices/echan.voice.gguf')
    );
  });
});
