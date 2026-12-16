import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadRawConfig } from '../src/shared/config.js';
import {
  BUILTIN_MODEL,
  MODEL_RIG_FILES,
  deriveModelName,
  initialModel,
  isModelDir,
  modelChoices,
  modelDirFor,
  selectModel,
  validModelName,
} from '../src/shared/models.js';
import { avatarsDir, dataDir, modelDir, modelsDir } from '../src/shared/paths.js';
import { fresh } from './support.js';

const ctxFor = (/** @type {string} */ dir) => ({ env: { ECHAN_HOME: dir } });

/** Writes the files an imported model folder needs. */
function makeModel(/** @type {string} */ dir, files = MODEL_RIG_FILES) {
  mkdirSync(dir, { recursive: true });
  for (const file of files) writeFileSync(path.join(dir, file), 'x');
}

describe('model names', () => {
  it('accepts plain folder names, including unicode and spaces', () => {
    for (const name of ['deepseek', 'AnAn - model', '大肥鱼', 'kaguya_2', 'Echan']) {
      expect(validModelName(name), name).toBe(true);
    }
  });

  it('rejects empty, path-like, reserved-looking, and overlong names', () => {
    for (const name of [
      '',
      '.',
      '..',
      '.hidden',
      'trailing.',
      ' leading',
      'trailing ',
      'a/b',
      'a\\b',
      'a:b',
      'a*b',
      'a?b',
      'a\u0000b',
      'CON',
      'nul.txt',
      'com1',
      'LPT9.backup',
      'x'.repeat(81),
      null,
      7,
    ]) {
      expect(validModelName(name), String(name)).toBe(false);
    }
  });

  it('derives a default name from the source file or folder', () => {
    expect(deriveModelName('path/to/Echan.html')).toBe('Echan');
    expect(deriveModelName('path/to/大肥鱼.model3.json')).toBe('大肥鱼');
    expect(deriveModelName('C:\\models\\AnAn - model\\')).toBe('AnAn - model');
    expect(deriveModelName('bad:name?.model3.json')).toBe('bad-name-');
    expect(deriveModelName('...')).toBe('model');
    expect(deriveModelName('')).toBe('model');
    expect(deriveModelName('name . . ')).toBe('name');
    expect(deriveModelName('con.html')).toBe('model');
    expect(deriveModelName(`${'x'.repeat(100)}.html`)).toBe('x'.repeat(80));
  });
});

describe('model library folders', () => {
  it('maps built-in echan to model/ and named models to models/avatars/<name>', () => {
    const dir = fresh();
    const ctx = ctxFor(dir);
    expect(dataDir(ctx)).toBe(path.resolve(dir));
    expect(modelsDir(ctx)).toBe(path.join(path.resolve(dir), 'models'));
    expect(avatarsDir(ctx)).toBe(path.join(path.resolve(dir), 'models', 'avatars'));
    expect(modelDirFor(BUILTIN_MODEL, ctx)).toBe(modelDir(ctx));
    expect(modelDirFor('kaguya', ctx)).toBe(path.join(avatarsDir(ctx), 'kaguya'));
  });

  it('checks that a folder holds every required rig file', () => {
    const root = fresh();
    const full = path.join(root, 'full');
    makeModel(full);
    expect(isModelDir(full)).toBe(true);
    for (const missing of MODEL_RIG_FILES) {
      const dir = path.join(root, `missing-${missing}`);
      makeModel(
        dir,
        MODEL_RIG_FILES.filter((f) => f !== missing)
      );
      expect(isModelDir(dir), missing).toBe(false);
    }
    expect(isModelDir(path.join(root, 'nope'))).toBe(false);
  });

  it('lists the built-in model and complete library folders, sorted, skipping voices and junk', () => {
    const dir = fresh();
    const ctx = ctxFor(dir);
    makeModel(modelDir(ctx));
    makeModel(path.join(avatarsDir(ctx), 'zeta'));
    makeModel(path.join(avatarsDir(ctx), 'alpha'));
    makeModel(path.join(avatarsDir(ctx), '.hidden'));
    makeModel(path.join(avatarsDir(ctx), BUILTIN_MODEL));
    mkdirSync(path.join(avatarsDir(ctx), 'empty'));
    writeFileSync(path.join(avatarsDir(ctx), 'mine.voice.gguf'), 'x');
    const choices = modelChoices({ ctx, active: 'alpha' });
    expect(choices.map((c) => [c.name, c.active])).toEqual([
      [BUILTIN_MODEL, false],
      ['alpha', true],
      ['zeta', false],
    ]);
    expect(choices[0]).toMatchObject({
      dir: modelDir(ctx),
      summary: 'built-in E-chan model',
    });
    expect(choices[1]).toMatchObject({
      dir: path.join(avatarsDir(ctx), 'alpha'),
      summary: 'models/avatars/alpha',
    });
  });

  it('starts empty when no model folder exists or the library cannot be read', () => {
    const dir = fresh();
    const ctx = ctxFor(dir);
    expect(modelChoices({ ctx })).toEqual([]);
    writeFileSync(modelsDir(ctx), 'not a folder');
    expect(modelChoices({ ctx })).toEqual([]);
  });

  it('lists symlinked model folders but not symlinked files', () => {
    const dir = fresh();
    const ctx = ctxFor(dir);
    const target = path.join(dir, 'elsewhere', 'kaguya');
    makeModel(target);
    mkdirSync(avatarsDir(ctx), { recursive: true });
    symlinkSync(
      target,
      path.join(avatarsDir(ctx), 'kaguya'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    writeFileSync(path.join(avatarsDir(ctx), 'plain-file'), 'x');
    expect(modelChoices({ ctx }).map((c) => [c.name, c.dir])).toEqual([
      ['kaguya', path.join(avatarsDir(ctx), 'kaguya')],
    ]);
  });
});

describe('selectModel', () => {
  it('writes config.json model and preserves other settings', () => {
    const dir = fresh();
    const ctx = ctxFor(dir);
    const configFile = path.join(dir, 'config.json');
    writeFileSync(configFile, JSON.stringify({ avatar: true, tts: { voice: 'echan' } }));
    makeModel(modelDir(ctx));
    makeModel(path.join(avatarsDir(ctx), 'kaguya'));
    expect(selectModel('kaguya', { ctx, configFile })).toEqual({
      name: 'kaguya',
      dir: path.join(avatarsDir(ctx), 'kaguya'),
    });
    expect(loadRawConfig(configFile)).toEqual({
      avatar: true,
      tts: { voice: 'echan' },
      model: 'kaguya',
    });
    expect(selectModel(BUILTIN_MODEL, { ctx, configFile }).dir).toBe(modelDir(ctx));
    expect(loadRawConfig(configFile).model).toBe(BUILTIN_MODEL);
  });

  it('refuses invalid or missing models without writing config', () => {
    const dir = fresh();
    const ctx = ctxFor(dir);
    const configFile = path.join(dir, 'config.json');
    expect(() => selectModel('bad/name', { ctx, configFile })).toThrow(
      /invalid model name[\s\S]*Fix:/
    );
    expect(() => selectModel('nope', { ctx, configFile })).toThrow(
      /not installed[\s\S]*echan import/
    );
    makeModel(path.join(avatarsDir(ctx), 'alpha'));
    expect(() => selectModel('nope', { ctx, configFile })).toThrow(
      /not installed[\s\S]*alpha[\s\S]*echan model/
    );
    expect(modelChoices({ ctx, active: 'alpha' })).toEqual([
      {
        name: 'alpha',
        dir: path.join(avatarsDir(ctx), 'alpha'),
        summary: 'models/avatars/alpha',
        active: true,
      },
    ]);
    expect(loadRawConfig(configFile)).toEqual({});
  });
});

describe('initialModel', () => {
  it('honors ECHAN_MODEL over config', () => {
    const dir = fresh();
    const ctx = ctxFor(dir);
    const configFile = path.join(dir, 'config.json');
    makeModel(modelDir(ctx));
    expect(initialModel({ ctx, env: { ECHAN_MODEL: '/some/model' }, configFile })).toEqual({
      name: null,
      dir: path.resolve('/some/model'),
      override: true,
    });
  });

  it('defaults to the built-in model and follows config.json model', () => {
    const dir = fresh();
    const ctx = ctxFor(dir);
    const configFile = path.join(dir, 'config.json');
    makeModel(modelDir(ctx));
    expect(initialModel({ ctx, env: {}, configFile })).toEqual({
      name: BUILTIN_MODEL,
      dir: modelDir(ctx),
      override: false,
    });
    makeModel(path.join(avatarsDir(ctx), 'kaguya'));
    writeFileSync(configFile, JSON.stringify({ model: 'kaguya' }));
    expect(initialModel({ ctx, env: {}, configFile })).toEqual({
      name: 'kaguya',
      dir: path.join(avatarsDir(ctx), 'kaguya'),
      override: false,
    });
    expect(readFileSync(configFile, 'utf8')).toContain('kaguya');
  });

  it('fails with a fix when the configured model is invalid or missing', () => {
    const dir = fresh();
    const ctx = ctxFor(dir);
    const configFile = path.join(dir, 'config.json');
    writeFileSync(configFile, JSON.stringify({ model: 'bad/name' }));
    expect(() => initialModel({ ctx, env: {}, configFile })).toThrow(
      /invalid[\s\S]*Fix: echan model/
    );
    writeFileSync(configFile, JSON.stringify({ model: 'gone' }));
    expect(() => initialModel({ ctx, env: {}, configFile })).toThrow(
      /"gone" is not installed[\s\S]*Fix: echan model/
    );
    expect(() => initialModel({ ctx, env: {}, configFile: path.join(fresh(), 'x.json') })).toThrow(
      /"echan" is not installed[\s\S]*echan fetch/
    );
  });
});
