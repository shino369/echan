import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { main } from '../cli/echan.js';
import { NotRunningError } from '../src/shared/client.js';
import { MODEL_RIG_FILES, modelDirFor } from '../src/shared/models.js';
import { avatarsDir } from '../src/shared/paths.js';
import { captureIo, fresh } from './support.js';

/** Writes the files of a runnable model folder. */
function makeModel(/** @type {string} */ dir) {
  mkdirSync(dir, { recursive: true });
  for (const file of MODEL_RIG_FILES) writeFileSync(path.join(dir, file), 'x');
}

/** @param {Record<string, unknown>} [over] */
function io(over = {}) {
  const dir = fresh();
  const ctx = { env: { ECHAN_HOME: dir } };
  const configFile = path.join(dir, 'config.json');
  // The running app handles /v1/model itself (loads the model and saves config.json); the fake
  // only answers, so a CLI that wrongly writes config.json itself is caught.
  const request = vi.fn(async () => ({ status: 200, json: { ok: true } }));
  const t = captureIo({ env: { ECHAN_HOME: dir }, settingsFile: configFile, request, ...over });
  return {
    ...t,
    dir,
    ctx,
    configFile,
    models: avatarsDir(ctx),
    request,
    json: () => JSON.parse(readFileSync(configFile, 'utf8')),
  };
}

describe('echan model', () => {
  it('lists installed models, marking the active one and the folder', async () => {
    const t = io();
    makeModel(modelDirFor('echan', t.ctx));
    makeModel(path.join(t.models, 'alpha'));
    makeModel(path.join(t.models, 'kaguya'));
    writeFileSync(t.configFile, JSON.stringify({ model: 'alpha' }));
    expect(await main(['model'], t.deps)).toBe(0);
    expect(t.out).toEqual([
      `active: alpha (${path.join(t.models, 'alpha')})`,
      '  echan  built-in E-chan model',
      '* alpha  models/avatars/alpha',
      '  kaguya  models/avatars/kaguya',
      `models folder: ${path.join(t.dir, 'models')}`,
    ]);
    expect(t.request).not.toHaveBeenCalled();
  });

  it('shows ECHAN_MODEL as the active override and defaults to echan', async () => {
    const t = io();
    expect(await main(['model'], t.deps)).toBe(0);
    expect(t.out[0]).toBe('active: echan (not installed)');
    const dir = fresh();
    makeModel(path.join(dir, 'models', 'avatars', 'mine'));
    const t2 = io({ env: { ECHAN_HOME: dir, ECHAN_MODEL: path.join(dir, 'elsewhere') } });
    expect(await main(['model'], t2.deps)).toBe(0);
    expect(t2.out[0]).toBe(`active: ${path.join(dir, 'elsewhere')} (ECHAN_MODEL override)`);
    expect(t2.out).toContain('  mine  models/avatars/mine');
  });

  it.skipIf(process.platform !== 'win32')(
    'marks an ECHAN_MODEL override active regardless of path case',
    async () => {
      const dir = fresh();
      makeModel(path.join(dir, 'models', 'avatars', 'mine'));
      const override = path.join(dir, 'models', 'avatars', 'mine').toUpperCase();
      const t = io({ env: { ECHAN_HOME: dir, ECHAN_MODEL: override } });
      expect(await main(['model'], t.deps)).toBe(0);
      expect(t.out).toContain('* mine  models/avatars/mine');
    }
  );

  it('asks a running app to reload and leaves config.json to it', async () => {
    const t = io();
    makeModel(path.join(t.models, 'kaguya'));
    writeFileSync(t.configFile, JSON.stringify({ avatar: true, tts: { voice: 'echan' } }));
    expect(await main(['model', 'kaguya'], t.deps)).toBe(0);
    expect(t.json()).toEqual({ avatar: true, tts: { voice: 'echan' } });
    expect(t.request).toHaveBeenCalledWith(
      expect.objectContaining({
        path: '/v1/model',
        method: 'POST',
        json: { name: 'kaguya' },
        timeoutMs: 45_000,
      })
    );
    expect(t.out).toEqual([`model: kaguya (${path.join(t.models, 'kaguya')})`]);
  });

  it('saves the choice when the app is down, and reports a refused reload', async () => {
    const down = io({ request: vi.fn(async () => Promise.reject(new NotRunningError('down'))) });
    makeModel(path.join(down.models, 'alpha'));
    expect(await main(['model', 'alpha'], down.deps)).toBe(0);
    expect(down.json().model).toBe('alpha');
    expect(down.out[0]).toBe(`model: alpha (${path.join(down.models, 'alpha')})`);

    const refused = io({
      request: vi.fn(async () => ({ status: 500, json: { error: 'load failed', fix: 'retry' } })),
    });
    makeModel(path.join(refused.models, 'alpha'));
    expect(await main(['model', 'alpha'], refused.deps)).toBe(1);
    expect(refused.err).toEqual(['Error: load failed\nFix: retry']);
    expect(existsSync(refused.configFile)).toBe(false);
    expect(refused.out).toEqual([]);
  });

  it('refuses invalid, missing, and overlong model selections without changes', async () => {
    const t = io();
    makeModel(path.join(t.models, 'alpha'));
    expect(await main(['model', '../x'], t.deps)).toBe(1);
    expect(t.err.at(-1)).toMatch(/invalid model name[\s\S]*Fix:/);
    expect(await main(['model', 'nope'], t.deps)).toBe(1);
    expect(t.err.at(-1)).toMatch(/not installed[\s\S]*alpha[\s\S]*echan model/);
    expect(await main(['model', 'alpha', 'extra'], t.deps)).toBe(2);
    expect(t.request).not.toHaveBeenCalled();
    expect(existsSync(t.configFile)).toBe(false);
  });
});

describe('echan import into the models folder', () => {
  /** A mocked Cubism importer that writes a runnable model folder. */
  const importer = () =>
    vi.fn(async (/** @type {any} */ o) => {
      makeModel(o.outDir);
      await o.activate?.();
      return {
        outDir: o.outDir,
        files: [],
        report: { warnings: [] },
        inventory: { parameters: [{}], expressions: [], clips: [], clipAliases: {} },
      };
    });
  const viewer = () =>
    vi.fn(async (/** @type {any} */ o) => {
      makeModel(o.outDir);
      await o.activate?.();
      return {
        outDir: o.outDir,
        files: [],
        inventory: { parameters: [], expressions: [], clips: [], clipAliases: {} },
      };
    });

  it('redraws a restored folder without changing the selection when the active override is unnamed', async () => {
    let dir = '';
    const request = vi.fn(async (options) => {
      if (options.path === '/v1/health') {
        return { status: 200, json: { model: dir, modelName: null } };
      }
      if (options.json.reload) return { status: 200, json: { ok: true } };
      return { status: 500, json: { error: 'the avatar did not load' } };
    });
    const t = io({ importModel: importer(), request });
    dir = path.join(t.models, 'mine');
    makeModel(dir);
    writeFileSync(t.configFile, JSON.stringify({ model: 'echan' }));
    expect(await main(['import', 'mine.model3.json', '--force'], t.deps)).toBe(1);
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: '/v1/model', json: { reload: true } })
    );
    expect(t.json().model).toBe('echan');
  });

  it('saves a Cubism import into models/avatars/<name>, selects it, and reloads the app', async () => {
    const t = io({ importModel: importer() });
    expect(await main(['import', 'path/to/大肥鱼.model3.json'], t.deps)).toBe(0);
    expect(t.deps.importModel).toHaveBeenCalledWith({
      activate: expect.any(Function),
      modelPath: 'path/to/大肥鱼.model3.json',
      outDir: path.join(t.models, '大肥鱼'),
      force: false,
    });
    expect(existsSync(t.configFile)).toBe(false);
    expect(t.request).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/v1/model', method: 'POST', json: { name: '大肥鱼' } })
    );
    expect(t.out).toEqual([
      `Imported into ${path.join(t.models, '大肥鱼')}: 1 parameters, 0 expressions, 0 clips (no motions)`,
      'Active model: 大肥鱼',
    ]);
  });

  it('accepts --name and derives the model3 file name from a folder target', async () => {
    const t = io({ importModel: importer() });
    expect(await main(['import', 'M.model3.json', '--name', 'my model'], t.deps)).toBe(0);
    expect(t.deps.importModel).toHaveBeenCalledWith(
      expect.objectContaining({ outDir: path.join(t.models, 'my model') })
    );
    expect(existsSync(t.configFile)).toBe(false);

    const folder = fresh();
    writeFileSync(path.join(folder, 'zundamon.model3.json'), '{}');
    const t2 = io({ importModel: importer() });
    expect(await main(['import', folder], t2.deps)).toBe(0);
    expect(t2.deps.importModel).toHaveBeenCalledWith(
      expect.objectContaining({ outDir: path.join(t2.models, 'zundamon') })
    );

    const empty = fresh();
    const t3 = io({ importModel: importer() });
    expect(await main(['import', empty], t3.deps)).toBe(0);
    expect(t3.deps.importModel).toHaveBeenCalledWith(
      expect.objectContaining({ outDir: path.join(t3.models, path.basename(empty)) })
    );
  });

  it('saves viewer imports into the library and names them from the HTML', async () => {
    const t = io({ importViewer: viewer() });
    expect(await main(['import', 'Echan.html'], t.deps)).toBe(0);
    expect(t.deps.importViewer).toHaveBeenCalledWith({
      activate: expect.any(Function),
      htmlPath: 'Echan.html',
      outDir: path.join(t.models, 'Echan'),
      model3Path: undefined,
      force: false,
    });
    expect(existsSync(t.configFile)).toBe(false);
    expect(t.out[0]).toMatch(/clips \(no clip names; pass --model3\)$/);
    expect(t.out[1]).toBe('Active model: Echan');

    const htm = io({ importViewer: viewer() });
    expect(await main(['import', 'Viewer.HTM'], htm.deps)).toBe(0);
    expect(htm.deps.importViewer).toHaveBeenCalledWith(
      expect.objectContaining({ htmlPath: 'Viewer.HTM', outDir: path.join(htm.models, 'Viewer') })
    );
    expect(existsSync(htm.configFile)).toBe(false);
  });

  it('keeps --out as a direct write without changing the active model', async () => {
    const t = io({ importViewer: viewer() });
    expect(await main(['import', 'Echan.html', '--out', '/tmp/m', '--force'], t.deps)).toBe(0);
    expect(t.deps.importViewer).toHaveBeenCalledWith(
      expect.objectContaining({ outDir: '/tmp/m', force: true })
    );
    expect(existsSync(t.configFile)).toBe(false);
    expect(t.request).not.toHaveBeenCalled();
    expect(t.out).toHaveLength(1);
  });

  it('rejects --name with --out, invalid or reserved names, and does not select on failure', async () => {
    const t = io({ importModel: importer() });
    expect(await main(['import', 'a.model3.json', '--name', 'x', '--out', 'y'], t.deps)).toBe(2);
    expect(t.err.at(-1)).toMatch(/--name[\s\S]*--out/);
    expect(await main(['import', 'a.model3.json', '--name', 'bad/name'], t.deps)).toBe(2);
    expect(t.err.at(-1)).toMatch(/invalid model name/);
    expect(await main(['import', 'a.model3.json', '--name', 'echan'], t.deps)).toBe(2);
    expect(t.err.at(-1)).toMatch(/reserved/);
    const broken = io({
      importModel: vi.fn(async () => {
        throw new Error('bad model');
      }),
    });
    expect(await main(['import', 'a.model3.json'], broken.deps)).toBe(1);
    expect(existsSync(broken.configFile)).toBe(false);
    expect(broken.request).not.toHaveBeenCalled();
    // An explicit --out also skips selection bookkeeping.
    const direct = path.join(t.dir, 'direct');
    expect(await main(['import', 'a.model3.json', '--out', direct], t.deps)).toBe(0);
    expect(existsSync(t.configFile)).toBe(false);
    expect(t.request).not.toHaveBeenCalled();
  });
});
