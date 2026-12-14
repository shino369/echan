import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadSwitches, setSwitch } from '../src/shared/settings.js';
import { fresh } from './support.js';

const configFile = () => path.join(fresh(), 'config.json');

describe('switches', () => {
  it('are both off without a file', () => {
    expect(loadSwitches(configFile())).toEqual({ voice: false, avatar: false });
  });

  it('count only true booleans as on', () => {
    const file = configFile();
    writeFileSync(file, JSON.stringify({ voice: 'yes', avatar: true }));
    expect(loadSwitches(file)).toEqual({ voice: false, avatar: true });
    writeFileSync(file, '[true]');
    expect(loadSwitches(file)).toEqual({ voice: false, avatar: false });
  });

  it('set one switch and keep the other keys', () => {
    const file = configFile();
    writeFileSync(file, JSON.stringify({ avatar: true, scale: 0.8 }));
    expect(setSwitch(file, 'voice', true)).toEqual({ voice: true, avatar: true });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      avatar: true,
      scale: 0.8,
      voice: true,
    });
    expect(setSwitch(file, 'avatar', false)).toEqual({ voice: true, avatar: false });
  });

  it('replace a file that is not an object', () => {
    const file = configFile();
    writeFileSync(file, '"text"');
    expect(setSwitch(file, 'voice', true)).toEqual({ voice: true, avatar: false });
  });

  it('refuse an unknown switch', () => {
    expect(() => setSwitch(configFile(), /** @type {any} */ ('mute'), true)).toThrow(
      'unknown switch "mute"'
    );
  });
});
