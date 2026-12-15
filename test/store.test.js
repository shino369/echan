import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { debounce, loadJson, saveJson, saveUserCue } from '../src/shared/store.js';
import { fresh } from './support.js';

describe('loadJson and saveJson', () => {
  it('round-trips through an atomic write, creating the folder', () => {
    const file = path.join(fresh(), 'nested', 'state.json');
    saveJson(file, { a: 1 });
    expect(loadJson(file, {})).toEqual({ a: 1 });
    expect(readFileSync(file, 'utf8').endsWith('\n')).toBe(true);
  });

  it('falls back on a missing or broken file', () => {
    const d = fresh();
    expect(loadJson(path.join(d, 'none.json'), { b: 2 })).toEqual({ b: 2 });
    writeFileSync(path.join(d, 'bad.json'), '{');
    expect(loadJson(path.join(d, 'bad.json'), null)).toBeNull();
  });

  it('cleans up its temp file when writing fails', () => {
    const d = fresh();
    const targetDir = path.join(d, 'as-dir');
    mkdirSync(targetDir);
    expect(() => saveJson(targetDir, { a: 1 })).toThrow();
    expect(readdirSync(d).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });
});

describe('saveUserCue', () => {
  it('adds or replaces one cue in motions.user.json', () => {
    const file = path.join(fresh(), 'motions.user.json');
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
