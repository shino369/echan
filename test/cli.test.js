import { describe, expect, it, vi } from 'vitest';
import { main, USAGE } from '../cli/echan.js';

function io() {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  return {
    out,
    err,
    deps: {
      out: (/** @type {string} */ s) => out.push(s),
      err: (/** @type {string} */ s) => err.push(s),
    },
  };
}

describe('echan CLI', () => {
  it('prints help without a command', async () => {
    const t = io();
    expect(await main([], t.deps)).toBe(0);
    expect(t.out).toEqual([USAGE]);
    expect(await main(['--help'], t.deps)).toBe(0);
  });

  it('rejects an unknown command with a fix', async () => {
    const t = io();
    expect(await main(['dance'], t.deps)).toBe(2);
    expect(t.err[0]).toMatch(/Unknown command: dance\nFix: echan help/);
  });

  it('imports a viewer and summarizes the rig', async () => {
    const t = io();
    const importViewer = vi.fn(async () => ({
      outDir: '/m',
      files: [],
      inventory: {
        parameters: [{}, {}],
        expressions: [{}],
        clips: ['a'],
        clipAliases: { Idle: 'a' },
      },
    }));
    const code = await main(['import', 'E.html', '--out', '/m', '--model3', 'x.json', '--force'], {
      ...t.deps,
      importViewer: /** @type {any} */ (importViewer),
    });
    expect(code).toBe(0);
    expect(importViewer).toHaveBeenCalledWith({
      htmlPath: 'E.html',
      outDir: '/m',
      model3Path: 'x.json',
      force: true,
    });
    expect(t.out[0]).toBe('Imported into /m: 2 parameters, 1 expressions, 1 clips (Idle)');
  });

  it('defaults the model folder and hints at --model3', async () => {
    const t = io();
    const importViewer = vi.fn(async (/** @type {any} */ o) => ({
      outDir: o.outDir,
      files: [],
      inventory: { parameters: [], expressions: [], clips: [], clipAliases: {} },
    }));
    await main(['import', 'E.html'], {
      ...t.deps,
      importViewer: /** @type {any} */ (importViewer),
    });
    expect(t.out[0]).toMatch(/model: 0 parameters.*pass --model3/);
  });

  it('reports usage errors with exit 2', async () => {
    const t = io();
    expect(await main(['import'], t.deps)).toBe(2);
    expect(t.err[0]).toMatch(/one viewer HTML path\nFix: echan help/);
    expect(await main(['import', 'a', '--nope'], t.deps)).toBe(2);
  });

  it('reports failures with exit 1', async () => {
    const t = io();
    const importViewer = async () => {
      throw new Error('boom');
    };
    expect(
      await main(['import', 'E.html'], {
        ...t.deps,
        importViewer: /** @type {any} */ (importViewer),
      })
    ).toBe(1);
    expect(t.err[0]).toBe('Error: boom');
  });
});

describe('command lookup', () => {
  it('treats inherited object names as unknown commands', async () => {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const t = io();
      expect(await main([name], t.deps)).toBe(2);
      expect(t.err[0]).toBe(`Unknown command: ${name}\nFix: echan help`);
    }
  });
});
