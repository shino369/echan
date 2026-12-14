import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadSwitches, setSwitch } from '../src/shared/settings.js';

const fresh = () => path.join(mkdtempSync(path.join(tmpdir(), 'echan-settings-')), 'config.json');

describe('switches', () => {
  it('are both off without a file', () => {
    expect(loadSwitches(fresh())).toEqual({ voice: false, avatar: false });
  });

  it('count only true booleans as on', () => {
    const file = fresh();
    writeFileSync(file, JSON.stringify({ voice: 'yes', avatar: true }));
    expect(loadSwitches(file)).toEqual({ voice: false, avatar: true });
    writeFileSync(file, '[true]');
    expect(loadSwitches(file)).toEqual({ voice: false, avatar: false });
  });

  it('set one switch and keep the other keys', () => {
    const file = fresh();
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
    const file = fresh();
    writeFileSync(file, '"text"');
    expect(setSwitch(file, 'voice', true)).toEqual({ voice: true, avatar: false });
  });

  it('refuse an unknown switch', () => {
    expect(() => setSwitch(fresh(), /** @type {any} */ ('mute'), true)).toThrow(
      'unknown switch "mute"'
    );
  });
});
