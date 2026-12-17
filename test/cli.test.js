import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fresh } from './support.js';
import { writeMinimalPackage } from './cubism-fixtures.js';
import { MODEL_RIG_FILES } from '../src/shared/models.js';
import { main, USAGE } from '../cli/echan.js';
import { captureIo } from './support.js';

describe('echan CLI', () => {
  it('prints help without a command', async () => {
    const t = captureIo();
    expect(await main([], t.deps)).toBe(0);
    expect(t.out).toEqual([USAGE]);
    expect(await main(['--help'], t.deps)).toBe(0);
  });

  it('rejects an unknown command with a fix', async () => {
    const t = captureIo();
    expect(await main(['dance'], t.deps)).toBe(2);
    expect(t.err[0]).toMatch(/Unknown command: dance\nFix: echan help/);
  });

  it('imports a viewer and summarizes the rig', async () => {
    const t = captureIo();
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

  it('defaults to the models folder and hints at --model3', async () => {
    const home = fresh();
    const t = captureIo({
      env: { ECHAN_HOME: home },
      settingsFile: path.join(home, 'config.json'),
      request: vi.fn(async () => ({ status: 200, json: { ok: true } })),
    });
    const importViewer = vi.fn(async (/** @type {any} */ o) => {
      mkdirSync(o.outDir, { recursive: true });
      for (const file of MODEL_RIG_FILES) writeFileSync(path.join(o.outDir, file), 'x');
      await o.activate?.();
      return {
        outDir: o.outDir,
        files: [],
        inventory: { parameters: [], expressions: [], clips: [], clipAliases: {} },
      };
    });
    expect(
      await main(['import', 'E.html'], {
        ...t.deps,
        importViewer: /** @type {any} */ (importViewer),
      })
    ).toBe(0);
    expect(importViewer).toHaveBeenCalledWith(
      expect.objectContaining({ outDir: path.join(home, 'models', 'avatars', 'E') })
    );
    expect(t.out[0]).toMatch(/models[\\/]avatars[\\/]E: 0 parameters.*pass --model3/);
    expect(t.out[1]).toBe('Active model: E');
  });

  it('reports usage errors with exit 2', async () => {
    const t = captureIo();
    expect(await main(['import'], t.deps)).toBe(2);
    expect(t.err[0]).toMatch(
      /one viewer HTML, model folder, or model3\.json path\nFix: echan help/
    );
    expect(await main(['import', 'a', '--nope'], t.deps)).toBe(2);
  });

  it('imports a Cubism model folder and prints warnings', async () => {
    const t = captureIo();
    const importModel = vi.fn(async (/** @type {any} */ o) => ({
      outDir: o.outDir,
      files: [],
      report: { warnings: ['W1'] },
      inventory: {
        parameters: [{}],
        expressions: [],
        clips: ['Idle#0', 'Idle#1'],
        clipAliases: { Idle: 'Idle#0' },
      },
    }));
    const code = await main(['import', 'models/anan', '--out', '/m', '--force'], {
      ...t.deps,
      importModel: /** @type {any} */ (importModel),
    });
    expect(code).toBe(0);
    expect(importModel).toHaveBeenCalledWith({
      modelPath: 'models/anan',
      outDir: '/m',
      force: true,
    });
    expect(t.err).toEqual(['Warning: W1']);
    expect(t.out[0]).toBe('Imported into /m: 1 parameters, 0 expressions, 2 clips (Idle)');
  });

  it('routes model3 paths to the Cubism importer and rejects --model3 there', async () => {
    const home = fresh();
    const t = captureIo({
      env: { ECHAN_HOME: home },
      settingsFile: path.join(home, 'config.json'),
      request: vi.fn(async () => ({ status: 200, json: { ok: true } })),
    });
    const importModel = vi.fn(async (/** @type {any} */ o) => {
      mkdirSync(o.outDir, { recursive: true });
      for (const file of MODEL_RIG_FILES) writeFileSync(path.join(o.outDir, file), 'x');
      await o.activate?.();
      return {
        outDir: o.outDir,
        files: [],
        inventory: { parameters: [], expressions: [], clips: [], clipAliases: {} },
      };
    });
    expect(
      await main(['import', 'M.json'], { ...t.deps, importModel: /** @type {any} */ (importModel) })
    ).toBe(0);
    expect(importModel).toHaveBeenCalledWith({
      modelPath: 'M.json',
      outDir: path.join(home, 'models', 'avatars', 'M'),
      force: false,
      activate: expect.any(Function),
    });
    expect(t.out[0]).toMatch(/\(no motions\)$/);
    expect(t.out[1]).toBe('Active model: M');
    const t2 = captureIo();
    expect(await main(['import', 'models/x', '--model3', 'x.json'], t2.deps)).toBe(2);
    expect(t2.err[0]).toMatch(/--model3 applies to viewer HTML imports only/);
  });

  it('lists clip ids for Cubism imports without named motion groups', async () => {
    const run = async (/** @type {string[]} */ clips) => {
      const t = captureIo();
      const importModel = vi.fn(async (/** @type {any} */ o) => ({
        outDir: o.outDir,
        files: [],
        inventory: { parameters: [{}], expressions: [], clips, clipAliases: {} },
      }));
      await main(['import', 'M.json', '--out', '/m'], {
        ...t.deps,
        importModel: /** @type {any} */ (importModel),
      });
      return t.out[0];
    };
    expect(await run(['a', 'b'])).toBe(
      'Imported into /m: 1 parameters, 0 expressions, 2 clips (ids: a, b)'
    );
    expect(await run(['a', 'b', 'c', 'd'])).toBe(
      'Imported into /m: 1 parameters, 0 expressions, 4 clips (ids: a, b, c, +1 more)'
    );
  });

  it('imports a synthetic Cubism package with the real importer', async () => {
    const t = captureIo();
    const out = path.join(fresh(), 'model');
    const pkg = writeMinimalPackage(fresh());
    expect(await main(['import', pkg.model3Path, '--out', out], t.deps)).toBe(0);
    expect(t.err).toEqual([]);
    expect(t.out[0]).toBe(`Imported into ${out}: 4 parameters, 1 expressions, 1 clips (Idle)`);
  });

  it('runs the real viewer importer for viewer HTML paths', async () => {
    const dir = fresh();
    const html = path.join(dir, 'bad.html');
    writeFileSync(html, '<html></html>');
    const t = captureIo();
    expect(await main(['import', html, '--out', path.join(dir, 'model')], t.deps)).toBe(1);
    expect(t.err[0]).toMatch(/Error: No module script/);
  });

  it('reports failures with exit 1', async () => {
    const t = captureIo();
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
      const t = captureIo();
      expect(await main([name], t.deps)).toBe(2);
      expect(t.err[0]).toBe(`Unknown command: ${name}\nFix: echan help`);
    }
  });
});
