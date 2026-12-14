import { existsSync, mkdtempSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { withEngineLock } from '../../src/voice/voice.js';

const fresh = () => realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-lock-')));

describe('withEngineLock', () => {
  it('runs engine commands one at a time and releases the lock', async () => {
    const dir = fresh();
    /** @type {string[]} */
    const order = [];
    /** @type {() => void} */
    let release = () => {};
    const first = withEngineLock(dir, async () => {
      order.push('reload start');
      await new Promise((r) => (release = () => r(undefined)));
      order.push('reload end');
    });
    const second = withEngineLock(dir, async () => order.push('on'), { pollMs: 5 });
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual(['reload start']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['reload start', 'reload end', 'on']);
    expect(existsSync(path.join(dir, 'engine.lock'))).toBe(false);
  });

  it('takes over a stale lock and releases after a failure', async () => {
    const dir = fresh();
    const lock = path.join(dir, 'engine.lock');
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(lock, old, old);
    expect(await withEngineLock(dir, async () => 'ran', { pollMs: 5 })).toBe('ran');
    await expect(
      withEngineLock(dir, async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(existsSync(lock)).toBe(false);
  });
});
