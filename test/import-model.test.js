import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, test } from 'vitest';
import { publishModelDir } from '../src/tools/import-files.js';
import { clipAliasesFromClips, importModel, locateModel3 } from '../src/tools/import-model.js';
import { convertModel } from '../src/tools/cubism/convert.js';
import { fresh } from './support.js';
import { fakeRuntime } from './fake-runtime.js';
import { buildTinyMoc, png, writeMinimalPackage, writePackage } from './cubism-fixtures.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME = path.join(HERE, '..', 'src', 'tools', 'cubism', 'runtime');

describe('locateModel3', () => {
  it('rejects a missing path', () => {
    expect(() => locateModel3(path.join(fresh(), 'nope'))).toThrow(/not found[\s\S]*Fix:/);
  });

  it('accepts a model3.json file path', () => {
    const dir = fresh();
    const file = path.join(dir, 'M.model3.json');
    writeFileSync(file, '{}');
    const loc = locateModel3(file);
    expect(loc.modelDir).toBe(path.resolve(dir));
    expect(loc.model3Name).toBe('M.model3.json');
  });

  it('finds a single model3.json in a folder, ignoring subdirectories', () => {
    const dir = fresh();
    writeFileSync(path.join(dir, 'A.Model3.json'), '{}');
    mkdirSync(path.join(dir, 'fake.model3.json'));
    mkdirSync(path.join(dir, 'sub'));
    writeFileSync(path.join(dir, 'sub', 'nested.model3.json'), '{}');
    const loc = locateModel3(dir);
    expect(loc.modelDir).toBe(path.resolve(dir));
    expect(loc.model3Name).toBe('A.Model3.json');
  });

  it('skips a dangling model3.json symlink', () => {
    const dir = fresh();
    writeFileSync(path.join(dir, 'A.model3.json'), '{}');
    try {
      symlinkSync(path.join(dir, 'missing.json'), path.join(dir, 'dangling.model3.json'));
    } catch (error) {
      // Windows without Developer Mode refuses file symlinks; nothing to exercise there.
      const code = /** @type {NodeJS.ErrnoException} */ (error).code;
      if (code === 'EPERM' || code === 'EACCES') return;
      throw error;
    }
    expect(locateModel3(dir).model3Name).toBe('A.model3.json');
  });

  it('rejects folders with no or several model3.json files', () => {
    const none = fresh();
    expect(() => locateModel3(none)).toThrow(/no \*\.model3\.json[\s\S]*Fix:/);
    const many = fresh();
    writeFileSync(path.join(many, 'a.model3.json'), '{}');
    writeFileSync(path.join(many, 'b.model3.json'), '{}');
    expect(() => locateModel3(many)).toThrow(/several model3\.json files[\s\S]*Fix:/);
  });
});

describe('clipAliasesFromClips', () => {
  it('maps each motion group to its first clip id', () => {
    expect(
      clipAliasesFromClips([
        { group: 'Idle', id: 'Idle' },
        { group: 'Walk', id: 'Walk#0' },
        { group: 'Walk', id: 'Walk#1' },
        { group: 'Nod', id: 'Nod' },
      ])
    ).toEqual({ Idle: 'Idle', Walk: 'Walk#0', Nod: 'Nod' });
    expect(clipAliasesFromClips([])).toEqual({});
    // Clips from an unnamed motion group get no alias.
    expect(
      clipAliasesFromClips([
        { group: '', id: 'clip' },
        { group: 'Idle', id: 'Idle' },
      ])
    ).toEqual({ Idle: 'Idle' });
  });

  it('handles prototype-named motion groups as plain keys', () => {
    const aliases = clipAliasesFromClips([
      { group: 'constructor', id: 'a' },
      { group: '__proto__', id: 'b' },
      { group: 'Idle', id: 'c' },
    ]);
    expect(Object.hasOwn(aliases, 'constructor')).toBe(true);
    expect(aliases.constructor).toBe('a');
    expect(Object.hasOwn(aliases, '__proto__')).toBe(true);
    expect(aliases['__proto__']).toBe('b');
    expect(aliases.Idle).toBe('c');
  });
});

describe('publishModelDir', () => {
  test('removes new model files when activation fails and keeps unrelated files', async () => {
    const out = path.join(fresh(), 'model');
    await expect(
      publishModelDir(out, [['rig.p2lrt', 'new']], {
        async activate() {
          writeFileSync(path.join(out, 'notes.txt'), 'keep');
          throw new Error('busy');
        },
      })
    ).rejects.toThrow('busy');
    expect(readdirSync(out)).toEqual(['notes.txt']);
  });

  test('keeps removing new model files when one rollback removal fails', async () => {
    const out = path.join(fresh(), 'model');
    let calls = 0;
    await expect(
      publishModelDir(
        out,
        [
          ['a.txt', 'a'],
          ['rig.p2lrt', 'rig'],
        ],
        {
          async activate() {
            throw new Error('invalid model');
          },
          /** @type {typeof rmSync} */
          rmSync(file, options) {
            calls += 1;
            if (calls === 1) throw Object.assign(new Error('busy file'), { code: 'EBUSY' });
            return rmSync(file, options);
          },
        }
      )
    ).rejects.toThrow('invalid model');
    expect(readdirSync(out)).toEqual(['a.txt']);
  });

  it('publishes files, replaces only generated ones, and leaves no staging folder behind', async () => {
    const root = fresh();
    const out = path.join(root, 'model');
    await publishModelDir(out, [
      ['a.txt', 'one'],
      ['b.bin', Buffer.from([1, 2])],
    ]);
    expect(readFileSync(path.join(out, 'a.txt'), 'utf8')).toBe('one');
    expect(readFileSync(path.join(out, 'b.bin')).equals(Buffer.from([1, 2]))).toBe(true);
    writeFileSync(path.join(out, 'notes.txt'), 'keep me');
    await publishModelDir(out, [['a.txt', 'two']]);
    expect(readFileSync(path.join(out, 'a.txt'), 'utf8')).toBe('two');
    expect(readFileSync(path.join(out, 'notes.txt'), 'utf8')).toBe('keep me');
    expect(readdirSync(out).sort()).toEqual(['a.txt', 'b.bin', 'notes.txt']);
    expect(readdirSync(root).filter((name) => name.startsWith('.echan-import-'))).toEqual([]);
    if (process.platform !== 'win32') {
      expect(statSync(out).mode & 0o777).toBe(0o700);
      expect(statSync(path.join(out, 'a.txt')).mode & 0o777).toBe(0o600);
    }
  });

  it('keeps the previous folder and cleans up when writing fails', async () => {
    const root = fresh();
    const out = path.join(root, 'model');
    await publishModelDir(out, [['old.txt', 'keep']]);
    await expect(
      publishModelDir(out, [
        ['new.txt', 'written'],
        ['bad.bin', /** @type {any} */ (123)],
      ])
    ).rejects.toThrow();
    expect(readdirSync(out)).toEqual(['old.txt']);
    expect(readFileSync(path.join(out, 'old.txt'), 'utf8')).toBe('keep');
    expect(readdirSync(root).filter((name) => name.startsWith('.echan-import-'))).toEqual([]);
  });

  it('rolls back already-swapped new files when a later swap fails', async () => {
    const root = fresh();
    const out = path.join(root, 'model');
    mkdirSync(out);
    writeFileSync(path.join(out, 'keep.txt'), 'unrelated');
    let calls = 0;
    const failingRename = (
      /** @type {import('node:fs').PathLike} */ src,
      /** @type {import('node:fs').PathLike} */ dest
    ) => {
      calls += 1;
      if (calls === 3) throw new Error('disk full');
      renameSync(src, dest);
    };
    await expect(
      publishModelDir(
        out,
        [
          ['a.txt', 'new a'],
          ['b.txt', 'new b'],
          ['c.txt', 'new c'],
        ],
        { renameSync: failingRename }
      )
    ).rejects.toThrow(/disk full/);
    expect(readdirSync(out)).toEqual(['keep.txt']);
    expect(readFileSync(path.join(out, 'keep.txt'), 'utf8')).toBe('unrelated');
    expect(readdirSync(root).filter((name) => name.startsWith('.echan-import-'))).toEqual([]);
  });

  it('restores all files when a swap fails and keeps the backup if a restore fails', async () => {
    const root = fresh();
    const out = path.join(root, 'model');
    await publishModelDir(out, [
      ['a.txt', 'old a'],
      ['b.txt', 'old b'],
    ]);
    let calls = 0;
    const failingRename = (
      /** @type {import('node:fs').PathLike} */ src,
      /** @type {import('node:fs').PathLike} */ dest
    ) => {
      calls += 1;
      if (calls === 4) throw new Error('swap b failed');
      if (calls === 6) throw new Error('restore a failed');
      renameSync(src, dest);
    };
    await expect(
      publishModelDir(
        out,
        [
          ['a.txt', 'new a'],
          ['b.txt', 'new b'],
        ],
        { renameSync: failingRename }
      )
    ).rejects.toThrow(/swap b failed/);
    expect(existsSync(path.join(out, 'a.txt'))).toBe(false);
    expect(readFileSync(path.join(out, 'b.txt'), 'utf8')).toBe('old b');
    const kept = readdirSync(root).filter((name) => name.startsWith('.echan-import-'));
    expect(kept).toHaveLength(1);
    expect(readdirSync(path.join(root, kept[0]))).toEqual(['a.txt']);
    expect(readFileSync(path.join(root, kept[0], 'a.txt'), 'utf8')).toBe('old a');
    rmSync(path.join(root, kept[0]), { recursive: true, force: true });
  });

  it('keeps the backup when restoring the current file fails', async () => {
    const root = fresh();
    const out = path.join(root, 'model');
    await publishModelDir(out, [['a.txt', 'old a']]);
    let calls = 0;
    const failingRename = (
      /** @type {import('node:fs').PathLike} */ src,
      /** @type {import('node:fs').PathLike} */ dest
    ) => {
      calls += 1;
      if (calls >= 2) throw new Error('swap failed');
      renameSync(src, dest);
    };
    await expect(
      publishModelDir(out, [['a.txt', 'new a']], { renameSync: failingRename })
    ).rejects.toThrow(/swap failed/);
    const kept = readdirSync(root).filter((name) => name.startsWith('.echan-import-'));
    expect(kept).toHaveLength(1);
    expect(readFileSync(path.join(root, kept[0], 'a.txt'), 'utf8')).toBe('old a');
    rmSync(path.join(root, kept[0]), { recursive: true, force: true });
  });
});

describe('importModel', () => {
  /** @param {string} dir */
  function simplePackage(dir) {
    return writePackage(dir, {
      moc: buildTinyMoc(),
      model3: {
        FileReferences: {
          Moc: 'model.moc3',
          Textures: ['tex.png'],
          Motions: {
            Idle: [{ File: 'idle.motion3.json' }],
            Walk: [{ File: 'walk.motion3.json' }, { File: 'walk2.motion3.json' }],
          },
        },
      },
      files: {
        'tex.png': png(2, 2),
        'idle.motion3.json': JSON.stringify({ Meta: { Duration: 1 }, Curves: [] }),
        'walk.motion3.json': JSON.stringify({ Meta: { Duration: 1 }, Curves: [] }),
        'walk2.motion3.json': JSON.stringify({ Meta: { Duration: 1 }, Curves: [] }),
      },
    });
  }

  it('writes the model folder with rig.json, clip aliases and bundled runtime files', async () => {
    const src = fresh();
    simplePackage(src);
    const out = path.join(fresh(), 'model');
    const instantiate = async () =>
      fakeRuntime({
        clips: ['Idle', 'Walk#0', 'Walk#1'],
        expressions: [],
        hitAreas: ['HitAreaBody'],
        parameters: [{ id: 'ParamAngleX', min: -30, max: 30, default: 0 }],
        canvas: [10, 20],
      }).exports;
    const result = await importModel({ modelPath: src, outDir: out, instantiate });
    expect(result.files).toEqual([
      'p2l.js',
      'p2l_runtime.wasm',
      'rig.p2lrt',
      'web_ui.json',
      'rig.json',
    ]);
    expect(
      readFileSync(path.join(out, 'p2l.js')).equals(readFileSync(path.join(RUNTIME, 'p2l.js')))
    ).toBe(true);
    expect(
      readFileSync(path.join(out, 'p2l_runtime.wasm')).equals(
        readFileSync(path.join(RUNTIME, 'p2l_runtime.wasm'))
      )
    ).toBe(true);
    const expected = convertModel(src, 'model.model3.json');
    expect(readFileSync(path.join(out, 'rig.p2lrt')).equals(expected.bytes)).toBe(true);
    const rig = JSON.parse(readFileSync(path.join(out, 'rig.json'), 'utf8'));
    expect(rig).toEqual({
      canvas: { height: 20, width: 10 },
      clips: ['Idle', 'Walk#0', 'Walk#1'],
      expressions: [],
      hitAreas: ['HitAreaBody'],
      parameters: [{ id: 'ParamAngleX', min: -30, max: 30, default: 0 }],
      clipAliases: { Idle: 'Idle', Walk: 'Walk#0' },
    });
    expect(JSON.parse(readFileSync(path.join(out, 'web_ui.json'), 'utf8'))).toEqual({
      title: path.basename(src),
      sliders: {},
    });
    expect(result.report.counts.clips).toBe(3);
  });

  it('accepts a model3.json path and checks the existing folder guard', async () => {
    const src = fresh();
    const pkg = simplePackage(src);
    const out = path.join(fresh(), 'model');
    const instantiate = async () =>
      fakeRuntime({ parameters: [], clips: [], expressions: [], hitAreas: [] }).exports;
    await importModel({ modelPath: pkg.model3Path, outDir: out, instantiate });
    await expect(
      importModel({ modelPath: pkg.model3Path, outDir: out, instantiate })
    ).rejects.toThrow(/already holds a model; pass --force/);
    await importModel({ modelPath: pkg.model3Path, outDir: out, force: true, instantiate });
  });

  it('keeps unrelated files in an existing out folder, including with --force', async () => {
    const src = fresh();
    const pkg = simplePackage(src);
    const out = path.join(fresh(), 'my-model');
    mkdirSync(out, { recursive: true });
    writeFileSync(path.join(out, 'notes.txt'), 'mine');
    const instantiate = async () =>
      fakeRuntime({ parameters: [], clips: [], expressions: [], hitAreas: [] }).exports;
    await importModel({ modelPath: pkg.model3Path, outDir: out, instantiate });
    expect(readFileSync(path.join(out, 'notes.txt'), 'utf8')).toBe('mine');
    writeFileSync(path.join(out, 'motions.json'), '{}');
    await importModel({ modelPath: pkg.model3Path, outDir: out, force: true, instantiate });
    expect(readFileSync(path.join(out, 'notes.txt'), 'utf8')).toBe('mine');
    expect(readFileSync(path.join(out, 'motions.json'), 'utf8')).toBe('{}');
    expect(readdirSync(out).sort()).toEqual([
      'motions.json',
      'notes.txt',
      'p2l.js',
      'p2l_runtime.wasm',
      'rig.json',
      'rig.p2lrt',
      'web_ui.json',
    ]);
  });

  it('propagates conversion errors before writing anything', async () => {
    const src = fresh();
    writePackage(src, { model3: { FileReferences: {} } });
    const out = path.join(fresh(), 'model');
    await expect(importModel({ modelPath: src, outDir: out })).rejects.toThrow(
      /no FileReferences\.Moc/
    );
  });

  it('imports the synthetic package with the real bundled runtime', async () => {
    const src = fresh();
    const pkg = writeMinimalPackage(src);
    const out = path.join(fresh(), 'model');
    const result = await importModel({ modelPath: pkg.model3Path, outDir: out });
    expect(result.report.version).toBe(5);
    expect(result.report.warnings).toEqual([]);
    expect(result.report.counts).toMatchObject({
      parameters: 4,
      meshes: 1,
      textures: 1,
      clips: 1,
      expressions: 1,
      hitAreas: 1,
    });
    expect(result.inventory).toMatchObject({
      canvas: { width: 200, height: 300 },
      clips: ['Idle'],
      expressions: ['smile'],
      hitAreas: ['Head'],
      clipAliases: { Idle: 'Idle' },
    });
    expect(result.inventory.parameters.map((/** @type {any} */ p) => p.id)).toEqual([
      'ParamEyeLOpen',
      'ParamEyeROpen',
      'ParamMouthOpenY',
      'ParamAngleX',
    ]);
    const rig = JSON.parse(readFileSync(path.join(out, 'rig.json'), 'utf8'));
    expect(rig).toEqual(result.inventory);
    expect(readFileSync(path.join(out, 'rig.p2lrt')).toString('latin1', 0, 5)).toBe('P2LRT');
  });
});
