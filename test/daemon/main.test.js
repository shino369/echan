import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fileLog, takeEventFile } from '../../src/daemon/main.js';

const fresh = () => realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-main-')));

describe('takeEventFile', () => {
  it('reads and removes a private event file in the data folder', () => {
    const dir = fresh();
    const file = path.join(dir, 'event-abc-1.json');
    writeFileSync(file, '{"payload":{}}', { mode: 0o600 });
    expect(takeEventFile(file, dir)).toEqual({ payload: {} });
    expect(existsSync(file)).toBe(false);
  });

  it('refuses files elsewhere, with other names, or readable by others', () => {
    const dir = fresh();
    const other = fresh();
    const outside = path.join(other, 'event-a.json');
    writeFileSync(outside, '{}', { mode: 0o600 });
    expect(takeEventFile(outside, dir)).toBeNull();
    const named = path.join(dir, 'config.json');
    writeFileSync(named, '{}', { mode: 0o600 });
    expect(takeEventFile(named, dir)).toBeNull();
    const open = path.join(dir, 'event-b.json');
    writeFileSync(open, '{}');
    chmodSync(open, 0o644);
    expect(takeEventFile(open, dir)).toBeNull();
    expect(existsSync(open)).toBe(true);
    expect(takeEventFile(undefined, dir)).toBeNull();
    expect(takeEventFile(path.join(dir, 'event-missing.json'), dir)).toBeNull();
  });
});

describe('fileLog', () => {
  it('appends lines and keeps one older file past the limit', () => {
    const dir = fresh();
    const file = path.join(dir, 'logs', 'daemon.log');
    const log = fileLog(file, 60);
    log('first');
    log('second');
    log('third');
    expect(readFileSync(`${file}.1`, 'utf8')).toMatch(/Z first\n.*Z second\n$/);
    expect(readFileSync(file, 'utf8')).toMatch(/Z third\n$/);
  });

  it('never throws when the folder cannot be made', () => {
    const dir = fresh();
    const blocker = path.join(dir, 'file');
    writeFileSync(blocker, '');
    expect(() => fileLog(path.join(blocker, 'daemon.log'))('x')).not.toThrow();
  });
});
