import { EventEmitter } from 'node:events';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { startEngineCli } from '../../src/daemon/engine.js';

/** A fake spawn whose child ends with [end] (an exit code, or an Error for a spawn failure). */
function fake(/** @type {number | Error} */ end) {
  /** @type {any[]} */
  const calls = [];
  const run = (/** @type {any[]} */ ...args) => {
    calls.push(args);
    const child = new EventEmitter();
    setImmediate(() =>
      end instanceof Error ? child.emit('error', end) : child.emit('close', end)
    );
    return child;
  };
  return { run: /** @type {any} */ (run), calls };
}

describe('startEngineCli', () => {
  it('runs voice.js on with this Node and reports whether it exited cleanly', async () => {
    const ok = fake(0);
    expect(await startEngineCli(ok.run)).toBe(true);
    const [cmd, args, options] = ok.calls[0];
    expect(cmd).toBe(process.execPath);
    expect(args).toEqual([path.join(path.resolve('src', 'voice'), 'voice.js'), 'on']);
    expect(options).toMatchObject({ stdio: 'ignore', windowsHide: true });
    expect(await startEngineCli(fake(1).run)).toBe(false);
    expect(await startEngineCli(fake(new Error('ENOENT')).run)).toBe(false);
  });
});
