import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { debounce, loadJson, saveJson, saveUserCue } from '../src/shared/store.js';

const dir = () => realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-store-')));

describe('loadJson and saveJson', () => {
  it('round-trips through an atomic write, creating the folder', () => {
    const file = path.join(dir(), 'nested', 'state.json');
    saveJson(file, { a: 1 });
    expect(loadJson(file, {})).toEqual({ a: 1 });
    expect(readFileSync(file, 'utf8').endsWith('\n')).toBe(true);
  });

  it('falls back on a missing or broken file', () => {
    const d = dir();
    expect(loadJson(path.join(d, 'none.json'), { b: 2 })).toEqual({ b: 2 });
    writeFileSync(path.join(d, 'bad.json'), '{');
    expect(loadJson(path.join(d, 'bad.json'), null)).toBeNull();
  });
});

describe('saveUserCue', () => {
  it('adds or replaces one cue in motions.user.json', () => {
    const file = path.join(dir(), 'motions.user.json');
    saveUserCue(file, 'wave', { description: 'w' });
    saveUserCue(file, 'nod2', { description: 'n' });
    saveUserCue(file, 'wave', { description: 'w2' });
    expect(loadJson(file, {})).toEqual({
      schema: 1,
      cues: { wave: { description: 'w2' }, nod2: { description: 'n' } },
    });
  });
});

describe('debounce', () => {
  it('runs once after the quiet period with the last arguments', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const d = debounce(fn, 100);
    d(1);
    d(2);
    vi.advanceTimersByTime(99);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledWith(2);
    d(3);
    d.flush();
    expect(fn).toHaveBeenLastCalledWith(3);
    d.flush();
    expect(fn).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});
