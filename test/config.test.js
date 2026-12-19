import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  FLAGS,
  FLAG_DEFAULTS,
  extractLegacyVoiceConfig,
  loadFlags,
  loadRawConfig,
  migrateLegacyConfig,
  migrateLegacyConfigSafely,
  needsLegacyVoiceMigration,
  setFlag,
  updateConfig,
  updateTtsConfig,
} from '../src/shared/config.js';
import { fresh } from './support.js';

const configFile = () => path.join(fresh(), 'config.json');

describe('unified config flags', () => {
  test('returns safe defaults when config.json does not exist', () => {
    expect(FLAGS).toEqual(['avatar', 'voice', 'bubble', 'progress', 'control']);
    expect(FLAG_DEFAULTS).toEqual({
      avatar: false,
      voice: false,
      bubble: true,
      progress: false,
      control: false,
    });
    expect(loadFlags(configFile())).toEqual({
      avatar: false,
      voice: false,
      bubble: true,
      progress: false,
      control: false,
    });
  });

  test('only accepts strict booleans and falls back to defaults otherwise', () => {
    const file = configFile();
    writeFileSync(
      file,
      JSON.stringify({ avatar: true, voice: 'yes', bubble: 'no', progress: 1, control: 'on' })
    );
    expect(loadFlags(file)).toEqual({
      avatar: true,
      voice: false,
      bubble: true,
      progress: false,
      control: false,
    });

    writeFileSync(file, '[true]');
    expect(loadFlags(file)).toEqual(FLAG_DEFAULTS);
  });

  test('setFlag updates one boolean flag and preserves tts and other keys', () => {
    const file = configFile();
    writeFileSync(
      file,
      JSON.stringify({ avatar: true, tts: { model: 'irodori-tts-v5', voice: 'echan' } })
    );

    expect(setFlag(file, 'voice', true)).toEqual({
      avatar: true,
      voice: true,
      bubble: true,
      progress: false,
      control: false,
    });
    expect(setFlag(file, 'bubble', false)).toEqual({
      avatar: true,
      voice: true,
      bubble: false,
      progress: false,
      control: false,
    });
    expect(setFlag(file, 'progress', true)).toEqual({
      avatar: true,
      voice: true,
      bubble: false,
      progress: true,
      control: false,
    });
    expect(setFlag(file, 'control', true)).toEqual({
      avatar: true,
      voice: true,
      bubble: false,
      progress: true,
      control: true,
    });

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      avatar: true,
      voice: true,
      bubble: false,
      progress: true,
      control: true,
      tts: { model: 'irodori-tts-v5', voice: 'echan' },
    });
  });

  test('setFlag replaces non-object file and rejects invalid flag names or non-booleans', () => {
    const file = configFile();
    writeFileSync(file, '"broken"');
    expect(setFlag(file, 'progress', true)).toEqual({
      avatar: false,
      voice: false,
      bubble: true,
      progress: true,
      control: false,
    });

    expect(() => setFlag(file, /** @type {any} */ ('mute'), true)).toThrow('unknown flag "mute"');
    expect(() => setFlag(file, 'voice', /** @type {any} */ ('on'))).toThrow(
      'flag "voice" must be a boolean'
    );
  });

  test('updateTtsConfig updates tts section without touching top-level boolean flags', () => {
    const file = configFile();
    setFlag(file, 'voice', true);
    setFlag(file, 'progress', true);

    const tts = updateTtsConfig(file, (cur) => ({
      ...cur,
      model: 'irodori-tts-v5',
      voice: 'echan-calm',
    }));
    expect(tts).toEqual({ model: 'irodori-tts-v5', voice: 'echan-calm' });
    expect(loadRawConfig(file)).toEqual({
      voice: true,
      progress: true,
      tts: { model: 'irodori-tts-v5', voice: 'echan-calm' },
    });
    expect(loadFlags(file)).toEqual({
      avatar: false,
      voice: true,
      bubble: true,
      progress: true,
      control: false,
    });
  });

  test('recovers from a stale lock file and times out on an active lock', () => {
    const file = configFile();
    const lock = `${file}.lock`;
    writeFileSync(lock, 'stale');
    const old = new Date(Date.now() - 10_000);
    utimesSync(lock, old, old);

    expect(setFlag(file, 'progress', true).progress).toBe(true);
    expect(existsSync(lock)).toBe(false);

    writeFileSync(lock, 'active');
    expect(() => setFlag(file, 'bubble', false, { lockTimeoutMs: 40, staleMs: 60_000 })).toThrow(
      'timed out waiting for config lock'
    );
  });

  test('times out cleanly when the lock path is an unremovable stale directory', () => {
    const file = configFile();
    const lock = `${file}.lock`;
    mkdirSync(lock);
    const old = new Date(Date.now() - 10_000);
    utimesSync(lock, old, old);
    expect(() => setFlag(file, 'progress', true, { lockTimeoutMs: 50, staleMs: 1000 })).toThrow(
      'timed out waiting for config lock'
    );
  });

  test('does not delete a stale lock while another waiter holds the reap lock, and cleans up stale reap locks', () => {
    const file = configFile();
    const lock = `${file}.lock`;
    const reap = `${lock}.reap`;
    writeFileSync(lock, 'stale');
    writeFileSync(reap, 'active-reap');
    const old = new Date(Date.now() - 10_000);
    utimesSync(lock, old, old);

    // Active reap lock prevents a second waiter from unlinking lockPath.
    expect(() => setFlag(file, 'progress', true, { lockTimeoutMs: 40, staleMs: 1000 })).toThrow(
      'timed out waiting for config lock'
    );
    expect(existsSync(lock)).toBe(true);

    // Once reap lock itself is stale, the waiter clears it and recovers cleanly.
    utimesSync(reap, old, old);
    expect(setFlag(file, 'progress', true, { lockTimeoutMs: 200, staleMs: 1000 }).progress).toBe(
      true
    );
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(reap)).toBe(false);
  });

  test('never creates the config lock while another process holds the reap mutex', () => {
    const file = configFile();
    const lock = `${file}.lock`;
    const reap = `${lock}.reap`;
    writeFileSync(reap, 'active-reap');

    expect(() => setFlag(file, 'progress', true, { lockTimeoutMs: 40, staleMs: 60_000 })).toThrow(
      'timed out waiting for config lock'
    );
    expect(existsSync(lock)).toBe(false);
  });

  test('writes an owner token while holding the lock and removes its own lock on release', () => {
    const file = configFile();
    const lock = `${file}.lock`;
    let owner = '';
    updateConfig(file, (cur) => {
      owner = readFileSync(lock, 'utf8');
      return { ...cur, voice: true };
    });

    expect(owner).not.toBe('');
    expect(existsSync(lock)).toBe(false);
  });

  test('release leaves a lock owned by another process untouched', () => {
    const file = configFile();
    const lock = `${file}.lock`;
    updateConfig(file, (cur) => {
      // Simulate a stale reaper unlinking our lock and another process acquiring a fresh one.
      rmSync(lock, { force: true });
      writeFileSync(lock, 'another-owner');
      return { ...cur, progress: true };
    });

    expect(readFileSync(lock, 'utf8')).toBe('another-owner');
  });
});

describe('extractLegacyVoiceConfig and migrateLegacyConfig', () => {
  test('extracts boolean or object progress and moves voice settings under tts', () => {
    expect(
      extractLegacyVoiceConfig({
        model: 'irodori-tts-v5',
        voice: 'echan',
        progress: { enabled: true, cooldownMs: 2500, maxChars: 120 },
      })
    ).toEqual({
      progress: true,
      tts: {
        model: 'irodori-tts-v5',
        voice: 'echan',
        progress: { cooldownMs: 2500, maxChars: 120 },
      },
    });

    expect(extractLegacyVoiceConfig({ model: 'drama', progress: true })).toEqual({
      progress: true,
      tts: { model: 'drama' },
    });

    expect(extractLegacyVoiceConfig({ progress: { enabled: false } })).toEqual({
      progress: false,
      tts: {},
    });

    expect(extractLegacyVoiceConfig(null)).toEqual({ progress: undefined, tts: {} });
  });

  test('migrates legacy src/voice/config.json and state.json bubble once, renaming legacy voice file', () => {
    const dir = fresh();
    const file = path.join(dir, 'config.json');
    const legacyVoice = path.join(dir, 'legacy-voice-config.json');
    const stateFile = path.join(dir, 'state.json');

    writeFileSync(file, JSON.stringify({ voice: true, avatar: true }));
    writeFileSync(
      legacyVoice,
      JSON.stringify({
        model: 'irodori-tts-v5',
        voice: 'echan',
        irodori: { steps: 40 },
        progress: { enabled: true, cooldownMs: 3000 },
      })
    );
    writeFileSync(
      stateFile,
      JSON.stringify({ scale: 1.2, avatar: { ui: { bubble: false, hooks: true } } })
    );

    const first = migrateLegacyConfig(file, { legacyVoiceFile: legacyVoice, stateFile });
    expect(first).toEqual({ migratedVoice: true, migratedBubble: true });
    expect(existsSync(legacyVoice)).toBe(false);
    expect(existsSync(`${legacyVoice}.migrated`)).toBe(true);

    expect(loadRawConfig(file)).toEqual({
      voice: true,
      avatar: true,
      bubble: false,
      progress: true,
      tts: {
        model: 'irodori-tts-v5',
        voice: 'echan',
        irodori: { steps: 40 },
        progress: { cooldownMs: 3000 },
      },
    });

    // Running again is a no-op.
    expect(migrateLegacyConfig(file, { legacyVoiceFile: legacyVoice, stateFile })).toEqual({
      migratedVoice: false,
      migratedBubble: false,
    });
  });

  test('does not overwrite existing tts, progress, or bubble in config.json', () => {
    const dir = fresh();
    const file = path.join(dir, 'config.json');
    const legacyVoice = path.join(dir, 'legacy.json');
    const stateFile = path.join(dir, 'state.json');

    writeFileSync(
      file,
      JSON.stringify({
        voice: false,
        avatar: true,
        bubble: true,
        progress: false,
        tts: { model: 'drama' },
      })
    );
    writeFileSync(legacyVoice, JSON.stringify({ model: 'irodori-tts-v5', progress: true }));
    writeFileSync(stateFile, JSON.stringify({ avatar: { ui: { bubble: false } } }));

    expect(migrateLegacyConfig(file, { legacyVoiceFile: legacyVoice, stateFile })).toEqual({
      migratedVoice: false,
      migratedBubble: false,
    });
    expect(loadRawConfig(file).tts).toEqual({ model: 'drama' });
    expect(loadFlags(file)).toEqual({
      avatar: true,
      voice: false,
      bubble: true,
      progress: false,
      control: false,
    });
  });

  test('ignores invalid legacy voice/state files and handles object progress without enabled', () => {
    expect(extractLegacyVoiceConfig({ progress: { cooldownMs: 1000 } })).toEqual({
      progress: undefined,
      tts: { progress: { cooldownMs: 1000 } },
    });
    expect(extractLegacyVoiceConfig({ progress: 'bad' })).toEqual({
      progress: undefined,
      tts: {},
    });

    const dir = fresh();
    const file = path.join(dir, 'config.json');
    const legacyVoice = path.join(dir, 'bad-voice.json');
    const stateFile = path.join(dir, 'bad-state.json');

    writeFileSync(legacyVoice, '"not-an-object"');
    writeFileSync(stateFile, JSON.stringify({ avatar: { ui: { hooks: true } } }));
    expect(migrateLegacyConfig(file, { legacyVoiceFile: legacyVoice, stateFile })).toEqual({
      migratedVoice: false,
      migratedBubble: false,
    });
    expect(existsSync(legacyVoice)).toBe(true);
    expect(migrateLegacyConfig(file)).toEqual({ migratedVoice: false, migratedBubble: false });
  });
});

describe('needsLegacyVoiceMigration and migrateLegacyConfigSafely', () => {
  test('detects only a valid legacy voice file when config.json has no tts', () => {
    const dir = fresh();
    const file = path.join(dir, 'config.json');
    const legacyVoice = path.join(dir, 'legacy.json');
    expect(needsLegacyVoiceMigration(file, legacyVoice)).toBe(false);
    expect(needsLegacyVoiceMigration(file)).toBe(false);
    writeFileSync(legacyVoice, '"bad"');
    expect(needsLegacyVoiceMigration(file, legacyVoice)).toBe(false);
    writeFileSync(legacyVoice, JSON.stringify({ model: 'irodori-tts-v5' }));
    expect(needsLegacyVoiceMigration(file, legacyVoice)).toBe(true);
    writeFileSync(file, JSON.stringify({ tts: { model: 'drama' } }));
    expect(needsLegacyVoiceMigration(file, legacyVoice)).toBe(false);
  });

  test('stops the daemon before renaming the legacy voice file', async () => {
    const dir = fresh();
    const file = path.join(dir, 'config.json');
    const legacyVoice = path.join(dir, 'legacy.json');
    writeFileSync(legacyVoice, JSON.stringify({ model: 'irodori-tts-v5', progress: true }));
    let legacyAtStop = false;
    const result = await migrateLegacyConfigSafely(
      file,
      { legacyVoiceFile: legacyVoice },
      async () => {
        legacyAtStop = existsSync(legacyVoice);
        return true;
      }
    );
    expect(legacyAtStop).toBe(true);
    expect(result).toEqual({ migratedVoice: true, migratedBubble: false });
    expect(existsSync(legacyVoice)).toBe(false);
    expect(existsSync(`${legacyVoice}.migrated`)).toBe(true);
  });

  test('keeps the legacy voice file when the daemon cannot be stopped and retries later', async () => {
    const dir = fresh();
    const file = path.join(dir, 'config.json');
    const legacyVoice = path.join(dir, 'legacy.json');
    writeFileSync(legacyVoice, JSON.stringify({ model: 'irodori-tts-v5' }));
    await expect(
      migrateLegacyConfigSafely(file, { legacyVoiceFile: legacyVoice }, async () => false)
    ).rejects.toThrow(/could not stop the running daemon/);
    expect(existsSync(legacyVoice)).toBe(true);
    expect(existsSync(file)).toBe(false);

    const retried = await migrateLegacyConfigSafely(
      file,
      { legacyVoiceFile: legacyVoice },
      async () => true
    );
    expect(retried).toEqual({ migratedVoice: true, migratedBubble: false });
    expect(existsSync(legacyVoice)).toBe(false);
  });

  test('does not stop the daemon when no legacy voice migration is pending', async () => {
    const dir = fresh();
    const file = path.join(dir, 'config.json');
    const stateFile = path.join(dir, 'state.json');
    writeFileSync(stateFile, JSON.stringify({ avatar: { ui: { bubble: false } } }));
    let stops = 0;
    const result = await migrateLegacyConfigSafely(file, { stateFile }, async () => {
      stops++;
      return false;
    });
    expect(stops).toBe(0);
    expect(result).toEqual({ migratedVoice: false, migratedBubble: true });
  });

  test('uses the shared daemon stop by default', async () => {
    const dir = fresh();
    const file = path.join(dir, 'config.json');
    const legacyVoice = path.join(dir, 'legacy.json');
    writeFileSync(legacyVoice, JSON.stringify({ model: 'irodori-tts-v5' }));
    const previous = process.env.ECHAN_HOME;
    process.env.ECHAN_HOME = fresh();
    try {
      const result = await migrateLegacyConfigSafely(file, { legacyVoiceFile: legacyVoice });
      expect(result).toEqual({ migratedVoice: true, migratedBubble: false });
    } finally {
      if (previous === undefined) delete process.env.ECHAN_HOME;
      else process.env.ECHAN_HOME = previous;
    }
  });
});
