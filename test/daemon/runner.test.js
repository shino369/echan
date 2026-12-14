import { describe, expect, it, vi } from 'vitest';
import { createRunner } from '../../src/daemon/runner.js';

/** A job that waits until released. */
function gate() {
  /** @type {() => void} */
  let release = () => {};
  const wait = new Promise((resolve) => (release = () => resolve(undefined)));
  return { wait, release };
}

describe('createRunner', () => {
  it('runs a job and goes idle', async () => {
    const onIdle = vi.fn();
    const runner = createRunner({ run: async () => {}, log: () => {}, onIdle });
    const done = runner.start('a');
    expect(runner.busy).toBe(true);
    await done;
    expect(runner.busy).toBe(false);
    expect(onIdle).toHaveBeenCalledOnce();
  });

  it('cancels the playing job when a new one starts', async () => {
    const first = gate();
    /** @type {string[]} */
    const events = [];
    /** @type {Record<string, () => boolean>} */
    const alive = {};
    const onIdle = vi.fn();
    const runner = createRunner({
      run: async (job, ctx) => {
        alive[job] = ctx.isAlive;
        ctx.onCancel(() => events.push(`cancel ${job}`));
        if (job === 'a') await first.wait;
        events.push(`end ${job}`);
      },
      log: () => {},
      onIdle,
    });
    const a = runner.start('a');
    await Promise.resolve();
    await Promise.resolve();
    const b = runner.start('b');
    expect(alive.a()).toBe(false);
    expect(events).toEqual(['cancel a']);
    await b;
    first.release();
    await a;
    expect(events).toEqual(['cancel a', 'end b', 'end a']);
    expect(onIdle).toHaveBeenCalledOnce();
    expect(runner.busy).toBe(false);
  });

  it('calls a late cancel hook at once', async () => {
    const calls = vi.fn();
    const runner = createRunner({
      run: async (_job, ctx) => {
        runner.cancel();
        ctx.onCancel(calls);
      },
      log: () => {},
    });
    await runner.start('a');
    expect(calls).toHaveBeenCalledOnce();
  });

  it('logs a failing job and a failing cancel hook', async () => {
    const log = vi.fn();
    const runner = createRunner({
      run: async (job, ctx) => {
        ctx.onCancel(() => {
          throw new Error('boom');
        });
        if (job === 'bad') throw new Error('engine gone');
        if (job === 'odd') throw 'text';
        await new Promise((r) => setTimeout(r, 5));
      },
      log,
    });
    await runner.start('bad');
    await runner.start('odd');
    const slow = runner.start('slow');
    await new Promise((r) => setTimeout(r, 1));
    runner.cancel();
    runner.cancel();
    await slow;
    expect(log.mock.calls.map((c) => c[0])).toEqual([
      'job: engine gone',
      'job: text',
      'cancel: boom',
    ]);
  });
});
