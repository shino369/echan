import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { download, installModel, packModel, pinnedModel, REQUIRED_FILES } from '../cli/assets.js';
import { main } from '../cli/echan.js';

const fresh = () => realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-asset-')));

/** A fake imported model and a repo root with LICENSE and assets.json. */
function world() {
  const root = fresh();
  const model = path.join(root, 'data', 'model');
  mkdirSync(model, { recursive: true });
  for (const f of [...REQUIRED_FILES, 'web_ui.json'])
    writeFileSync(path.join(model, f), `content of ${f}`);
  writeFileSync(path.join(root, 'LICENSE'), 'MIT and model terms');
  writeFileSync(
    path.join(root, 'assets.json'),
    JSON.stringify({ schema: 1, model: { version: null } })
  );
  return { root, model, assets: path.join(root, 'assets.json') };
}

async function packed() {
  const w = world();
  const { file, model } = await packModel({
    modelDir: w.model,
    licenseFile: path.join(w.root, 'LICENSE'),
    outDir: w.root,
    version: '2.2',
    assetsFile: w.assets,
  });
  return { ...w, file, pin: model };
}

describe('packModel', () => {
  it('packs the model files and LICENSE, and pins name, tag, size, and SHA-256', async () => {
    const { file, pin, assets, root } = await packed();
    expect(path.basename(file)).toBe('echan-model-2.2.tar.gz');
    expect(pin).toMatchObject({
      version: '2.2',
      name: 'echan-model-2.2.tar.gz',
      tag: 'model-v2.2',
    });
    expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(readFileSync(assets, 'utf8'))).toEqual({ schema: 1, model: pin });
    expect(readdirSync(root).filter((f) => f.startsWith('.pack-'))).toEqual([]);
  });

  it('refuses a bad version or a model with files missing', async () => {
    const w = world();
    const o = {
      modelDir: w.model,
      licenseFile: path.join(w.root, 'LICENSE'),
      outDir: w.root,
      assetsFile: w.assets,
    };
    await expect(packModel({ ...o, version: 'latest' })).rejects.toThrow(/version must look like/);
    await expect(packModel({ ...o, modelDir: fresh(), version: '1' })).rejects.toThrow(
      /has no p2l\.js/
    );
  });
});

describe('pinnedModel', () => {
  it('needs a full pin', async () => {
    const w = world();
    expect(() => pinnedModel(w.assets)).toThrow(/no model release is pinned/);
    const { assets, pin } = await packed();
    expect(pinnedModel(assets)).toEqual(pin);
  });
});

describe('installModel', () => {
  it('installs only the known files from a matching archive', async () => {
    const { file, pin } = await packed();
    const target = path.join(fresh(), 'model');
    expect(await installModel({ archive: file, model: pin, modelDir: target })).toEqual({
      modelDir: target,
    });
    expect(readdirSync(target).sort()).toEqual([
      'LICENSE',
      'p2l.js',
      'p2l_runtime.wasm',
      'rig.json',
      'rig.p2lrt',
      'web_ui.json',
    ]);
    expect(readdirSync(path.dirname(target))).toEqual(['model']);
  });

  it('refuses other bytes, and an existing model without --force', async () => {
    const { file, pin } = await packed();
    const target = path.join(fresh(), 'model');
    await expect(
      installModel({ archive: file, model: { ...pin, sha256: '0'.repeat(64) }, modelDir: target })
    ).rejects.toThrow(/not the pinned model 2\.2/);
    mkdirSync(target);
    await expect(installModel({ archive: file, model: pin, modelDir: target })).rejects.toThrow(
      /--force/
    );
    const now = () => new Date('2026-12-14T10:00:00Z');
    const result = await installModel({
      archive: file,
      model: pin,
      modelDir: target,
      force: true,
      now,
    });
    expect(result.kept).toBe(`${target}.old-2026-12-14T10-00-00-000Z`);
    expect(existsSync(path.join(target, 'rig.p2lrt'))).toBe(true);
  });

  it('refuses an archive without the model files, and reports a tar failure', async () => {
    const w = world();
    const { spawnSync } = await import('node:child_process');
    const odd = path.join(w.root, 'odd.tar.gz');
    spawnSync('tar', ['-czf', odd, 'LICENSE'], { cwd: w.root });
    const { sha256File } = await import('../cli/assets.js');
    const pin = {
      version: '1',
      name: 'odd.tar.gz',
      tag: 't',
      sha256: await sha256File(odd),
      bytes: 1,
    };
    await expect(
      installModel({ archive: odd, model: pin, modelDir: path.join(fresh(), 'm') })
    ).rejects.toThrow(/has no p2l\.js/);
    const junk = path.join(w.root, 'junk.tar.gz');
    writeFileSync(junk, 'not a tarball');
    const junkPin = { ...pin, sha256: await sha256File(junk) };
    await expect(
      installModel({ archive: junk, model: junkPin, modelDir: path.join(fresh(), 'm') })
    ).rejects.toThrow(/tar failed/);
  });
});

describe('installModel links', () => {
  it.skipIf(process.platform === 'win32')('refuses symlinks among the model files', async () => {
    const w = world();
    const { spawnSync } = await import('node:child_process');
    const { sha256File } = await import('../cli/assets.js');
    const secret = path.join(w.root, 'secret');
    writeFileSync(secret, 'do not copy');
    /** @type {[string, string[]][]} */
    const cases = [
      ['p2l.js', REQUIRED_FILES],
      ['LICENSE', [...REQUIRED_FILES, 'LICENSE']],
    ];
    for (const [name, files] of cases) {
      const stage = fresh();
      for (const f of files) if (f !== name) writeFileSync(path.join(stage, f), `content of ${f}`);
      symlinkSync(secret, path.join(stage, name));
      const archive = path.join(w.root, `link-${name}.tar.gz`);
      spawnSync('tar', ['-czf', archive, ...files], { cwd: stage });
      const pin = {
        version: '1',
        name: 'x',
        tag: 't',
        sha256: await sha256File(archive),
        bytes: 1,
      };
      const target = path.join(fresh(), 'model');
      await expect(installModel({ archive, model: pin, modelDir: target })).rejects.toThrow(
        new RegExp(`${name.replace('.', '\\.')} is not a regular file`)
      );
      expect(existsSync(target)).toBe(false);
    }
  });
});

describe('download', () => {
  const pin = {
    version: '2.2',
    name: 'echan-model-2.2.tar.gz',
    tag: 'model-v2.2',
    sha256: 'x',
    bytes: 10,
  };
  /** @param {number} status @param {Uint8Array[]} [chunks] */
  const fake = (status, chunks = []) =>
    /** @type {any} */ (
      async (/** @type {string} */ url) => ({
        ok: status === 200,
        status,
        url,
        body:
          status === 200
            ? (async function* () {
                yield* chunks;
              })()
            : null,
      })
    );

  it('saves the release asset from GitHub', async () => {
    const file = path.join(fresh(), 'a.tgz');
    /** @type {string[]} */
    const urls = [];
    const f = /** @type {any} */ (
      async (/** @type {string} */ url, /** @type {any} */ o) => {
        urls.push(url);
        return fake(200, [Buffer.from('12345')])(url, o);
      }
    );
    await download(pin, file, f);
    expect(urls).toEqual([
      'https://github.com/shino369/echan/releases/download/model-v2.2/echan-model-2.2.tar.gz',
    ]);
    expect(readFileSync(file, 'utf8')).toBe('12345');
  });

  it('explains a private repo and stops past the pinned size', async () => {
    await expect(download(pin, path.join(fresh(), 'a'), fake(404))).rejects.toThrow(
      /gh release download model-v2\.2/
    );
    await expect(download(pin, path.join(fresh(), 'a'), fake(500))).rejects.toThrow(/HTTP 500/);
    await expect(
      download(pin, path.join(fresh(), 'a'), fake(200, [Buffer.alloc(11)]))
    ).rejects.toThrow(/larger than the pinned/);
  });
});

describe('echan fetch and pack-model', () => {
  /** @param {string} root @param {string} model */
  const io = (root, model, extra = {}) => {
    /** @type {string[]} */
    const out = [];
    /** @type {string[]} */
    const err = [];
    return {
      out,
      err,
      deps: /** @type {any} */ ({
        out: (/** @type {string} */ s) => out.push(s),
        err: (/** @type {string} */ s) => err.push(s),
        root,
        modelDir: model,
        ...extra,
      }),
    };
  };

  it('packs, then fetches from a file', async () => {
    const w = world();
    const t = io(w.root, w.model);
    expect(await main(['pack-model', '--version', '2.3', '--out', w.root], t.deps)).toBe(0);
    expect(t.out[1]).toMatch(/tag model-v2\.3/);
    const target = path.join(fresh(), 'model');
    const f = io(w.root, target);
    expect(
      await main(['fetch', '--file', path.join(w.root, 'echan-model-2.3.tar.gz')], f.deps)
    ).toBe(0);
    expect(f.out).toEqual([
      `Installed E-chan model 2.3 in ${target}`,
      'The model is for personal use only; see LICENSE.',
    ]);
    expect(await main(['pack-model'], t.deps)).toBe(2);
  });

  it('downloads when no file is given and cleans up after', async () => {
    const { file, root } = await packed();
    const bytes = readFileSync(file);
    const target = path.join(fresh(), 'model');
    mkdirSync(target);
    const fetchImpl = /** @type {any} */ (
      async () => ({
        ok: true,
        status: 200,
        body: (async function* () {
          yield bytes;
        })(),
      })
    );
    const t = io(root, target, { fetch: fetchImpl });
    expect(await main(['fetch', '--force'], t.deps)).toBe(0);
    expect(t.out[0]).toMatch(/^Downloading echan-model-2\.2\.tar\.gz/);
    expect(t.out[2]).toMatch(/previous model is kept/);
    expect(readdirSync(path.dirname(target)).filter((n) => n.startsWith('.download-'))).toEqual([]);
    const fails = io(root, path.join(fresh(), 'model'), {
      fetch: /** @type {any} */ (async () => ({ ok: false, status: 404 })),
    });
    expect(await main(['fetch'], fails.deps)).toBe(1);
    expect(fails.err[0]).toMatch(/gh release download/);
    expect(readdirSync(path.dirname(fails.deps.modelDir))).toEqual([]);
  });
});
