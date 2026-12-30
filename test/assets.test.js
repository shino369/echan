import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import {
  download,
  installModel,
  packModel,
  pinnedModel,
  REQUIRED_FILES,
  tarBinary,
} from '../cli/assets.js';
import { main } from '../cli/echan.js';
import { modelChoices } from '../src/shared/models.js';
import { captureIo, fresh } from './support.js';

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

describe('tarBinary', () => {
  it('prefers the Windows bsdtar only when it exists', () => {
    const exists = vi.fn(() => true);
    const expected = path.join('C:\\Windows', 'System32', 'tar.exe');
    expect(tarBinary('win32', { SystemRoot: 'C:\\Windows' }, exists)).toBe(expected);
    expect(exists).toHaveBeenCalledWith(expected);
    expect(tarBinary('win32', { SystemRoot: 'C:\\Windows' }, () => false)).toBe('tar');
    expect(tarBinary('win32', {}, () => false)).toBe('tar');
    expect(tarBinary('linux')).toBe('tar');
  });
});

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
  it('needs a full valid pin', async () => {
    const w = world();
    expect(() => pinnedModel(w.assets)).toThrow(/no model release is pinned/);
    const { assets, pin } = await packed();
    expect(pinnedModel(assets)).toEqual(pin);
    for (const bad of [
      { ...pin, name: '../evil.tar.gz' },
      { ...pin, bytes: /** @type {any} */ ('123') },
      { ...pin, sha256: 'not-hex' },
      { ...pin, tag: 'bad/tag' },
    ]) {
      const f = path.join(fresh(), 'assets.json');
      writeFileSync(f, JSON.stringify({ schema: 1, model: bad }));
      expect(() => pinnedModel(f)).toThrow(/invalid pinned model/);
    }
  });
});

describe('installModel', () => {
  it('keeps backups inside the writable volume and out of the model picker', async () => {
    const w = await packed();
    const home = fresh(),
      parent = path.join(home, 'models', 'avatars'),
      target = path.join(parent, 'Emma');
    mkdirSync(target, { recursive: true });
    for (const f of REQUIRED_FILES) writeFileSync(path.join(target, f), 'original');
    const result = await installModel({
      archive: w.file,
      model: w.pin,
      modelDir: target,
      force: true,
      library: true,
    });
    const backup = result.kept ?? '';
    expect(path.dirname(backup)).toBe(parent);
    expect(path.basename(backup)).toMatch(/^\.Emma\.old-/);
    expect(readFileSync(path.join(backup, 'rig.json'), 'utf8')).toBe('original');
    expect(modelChoices({ ctx: { env: { ECHAN_HOME: home } } }).map((m) => m.name)).toEqual([
      'Emma',
    ]);
  });

  it('preserves relative references inside a model backup', async (ctx) => {
    const w = await packed();
    const parent = path.join(fresh(), 'models', 'avatars');
    const target = path.join(parent, 'Emma'),
      shared = path.join(parent, 'Base');
    mkdirSync(target, { recursive: true });
    mkdirSync(shared);
    writeFileSync(path.join(shared, 'rig.p2lrt'), 'original');
    try {
      symlinkSync('../Base/rig.p2lrt', path.join(target, 'rig.p2lrt'), 'file');
    } catch (error) {
      if (
        process.platform === 'win32' &&
        /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM'
      )
        return ctx.skip();
      throw error;
    }
    const result = await installModel({
      archive: w.file,
      model: w.pin,
      modelDir: target,
      force: true,
      library: true,
    });
    expect(readFileSync(path.join(result.kept ?? '', 'rig.p2lrt'), 'utf8')).toBe('original');
  });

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

/** Writes a valid unsigned tar header checksum into bytes 148..156. */
function signTarHeader(/** @type {Buffer} */ header) {
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'latin1');
}

/** Builds a minimal ustar `.tar.gz` in memory for cross-platform archive security tests. */
function makeTarGz(/** @type {{ name: string, type?: number, data?: string }[]} */ entries) {
  /** @type {Buffer[]} */
  const blocks = [];
  for (const e of entries) {
    const header = Buffer.alloc(512);
    header.write(e.name, 0, 100, 'utf8');
    const body = Buffer.from(e.data ?? '');
    header.write(body.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'latin1');
    header[156] = e.type ?? 0x30;
    header.write('ustar\0', 257, 6, 'latin1');
    signTarHeader(header);
    blocks.push(header);
    if (body.length) {
      const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512);
      body.copy(padded);
      blocks.push(padded);
    }
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

describe('installModel archive safety', () => {
  it('refuses tar-slip paths, symlinks, non-regular entries, and empty archives on every OS', async () => {
    const { sha256File } = await import('../cli/assets.js');
    const run = async (/** @type {Buffer} */ gz) => {
      const archive = path.join(fresh(), 'test.tar.gz');
      writeFileSync(archive, gz);
      const pin = {
        version: '1',
        name: 'test.tar.gz',
        tag: 't',
        sha256: await sha256File(archive),
        bytes: gz.length,
      };
      return installModel({ archive, model: pin, modelDir: path.join(fresh(), 'model') });
    };
    await expect(run(makeTarGz([{ name: '../evil.txt', data: 'x' }]))).rejects.toThrow(
      /unsafe path/
    );
    await expect(run(makeTarGz([{ name: 'p2l.js', type: 0x32 }]))).rejects.toThrow(
      /p2l\.js is not a regular file/
    );
    await expect(run(makeTarGz([{ name: 'extra', type: 0x32 }]))).rejects.toThrow(
      /extra is not a regular file/
    );
    await expect(run(makeTarGz([]))).rejects.toThrow(/empty archive/);
    // PAX extended header (0x78) is skipped safely before missing-file validation.
    await expect(
      run(
        makeTarGz([{ name: 'PaxHeader', type: 0x78, data: '12 path=x\n' }, { name: 'other.txt' }])
      )
    ).rejects.toThrow(/has no p2l\.js/);
    // Invalid octal size past buffer end fails cleanly.
    const badHeader = Buffer.alloc(1024);
    badHeader.write('p2l.js', 0, 100, 'utf8');
    badHeader.write('77777777777\0', 124, 12, 'latin1');
    badHeader[156] = 0x30;
    badHeader.write('ustar\0', 257, 6, 'latin1');
    signTarHeader(badHeader);
    await expect(run(gzipSync(badHeader))).rejects.toThrow(/invalid entry size/);
    // Corrupt tar checksum (bad octal and mismatch) and non-octal size are refused.
    const badSum = Buffer.alloc(1024);
    badSum.write('p2l.js', 0, 100, 'utf8');
    badSum.write('000001\0 ', 148, 8, 'latin1');
    await expect(run(gzipSync(badSum))).rejects.toThrow(/checksum mismatch/);
    const nonOctalSum = Buffer.alloc(1024);
    nonOctalSum.write('p2l.js', 0, 100, 'utf8');
    nonOctalSum.write('zzzzzz\0 ', 148, 8, 'latin1');
    await expect(run(gzipSync(nonOctalSum))).rejects.toThrow(/invalid header checksum/);
    const nonOctalSize = Buffer.alloc(1024);
    nonOctalSize.write('p2l.js', 0, 100, 'utf8');
    nonOctalSize.write('10xyz\0', 124, 12, 'latin1');
    signTarHeader(nonOctalSize);
    await expect(run(gzipSync(nonOctalSize))).rejects.toThrow(/invalid entry size/);
  });

  it('refuses a non-regular archive or one exceeding maxBytes before staging', async () => {
    const dir = fresh();
    const dummyModel = {
      version: '1',
      name: 'test.tar.gz',
      tag: 't',
      sha256: 'a'.repeat(64),
      bytes: 10,
    };
    await expect(
      installModel({ archive: dir, model: dummyModel, modelDir: path.join(fresh(), 'model') })
    ).rejects.toThrow(/not a regular file/);
    const archive = path.join(dir, 'big.tar.gz');
    writeFileSync(archive, Buffer.alloc(64));
    await expect(
      installModel({
        archive,
        model: dummyModel,
        modelDir: path.join(fresh(), 'model'),
        maxBytes: 16,
      })
    ).rejects.toThrow(/size limit/);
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

  it('follows HTTPS redirects and refuses HTTP downgrade or redirect loops', async () => {
    const file = path.join(fresh(), 'r.tgz');
    let step = 0;
    const okRedirect = /** @type {any} */ (
      async (/** @type {string} */ url) => {
        if (step++ === 0) {
          return {
            ok: false,
            status: 302,
            url,
            headers: new Headers({ location: 'https://objects.example.com/a.tar.gz' }),
          };
        }
        return fake(200, [Buffer.from('ok')])(url);
      }
    );
    await download(pin, file, okRedirect);
    expect(readFileSync(file, 'utf8')).toBe('ok');
    const downgrade = /** @type {any} */ (
      async (/** @type {string} */ url) => ({
        ok: false,
        status: 302,
        url,
        headers: new Headers({ location: 'http://evil.example.com/a.tar.gz' }),
      })
    );
    await expect(download(pin, path.join(fresh(), 'bad'), downgrade)).rejects.toThrow(
      /non-HTTPS redirect/
    );
    const loop = /** @type {any} */ (
      async (/** @type {string} */ url) => ({
        ok: false,
        status: 302,
        url,
        headers: new Headers({ location: url }),
      })
    );
    await expect(download(pin, path.join(fresh(), 'loop'), loop)).rejects.toThrow(
      /redirect failed/
    );
  });

  it('explains a private repo and stops past the pinned size', async () => {
    await expect(download(pin, path.join(fresh(), 'a'), fake(404))).rejects.toThrow(
      /gh release download model-v2\.2/
    );
    await expect(download(pin, path.join(fresh(), 'a'), fake(500))).rejects.toThrow(/HTTP 500/);
    await expect(
      download(pin, path.join(fresh(), 'a'), fake(200, [Buffer.alloc(11)]))
    ).rejects.toThrow(/larger than the pinned/);
    // WriteStream error (missing folder) rejects cleanly without an unhandled stream error.
    await expect(
      download(pin, path.join(fresh(), 'missing', 'a.tgz'), fake(200, [Buffer.from('ok')]))
    ).rejects.toThrow();
    // Large streaming payload exercises WriteStream backpressure (drain) cleanly.
    const bigFile = path.join(fresh(), 'big.tgz');
    const bigBuf = Buffer.alloc(200 * 1024, 0x61);
    await download({ ...pin, bytes: bigBuf.length }, bigFile, fake(200, [bigBuf]));
    expect(readFileSync(bigFile).length).toBe(bigBuf.length);
  });
});

describe('echan fetch and pack-model', () => {
  /** @param {string} root @param {string} model */
  const io = (root, model, extra = {}) => captureIo({ root, modelDir: model, ...extra });

  it('fetches both pins, keeps existing models and selection, and installs just the missing model on retry', async () => {
    const w = await packed();
    const home = fresh();
    const config = path.join(home, 'config.json');
    writeFileSync(config, JSON.stringify({ model: 'mine' }));
    const avatar = path.join(home, 'models', 'avatars', 'Emma');
    const { file, model } = await packModel({
      modelDir: w.model,
      licenseFile: path.join(w.root, 'LICENSE'),
      outDir: w.root,
      version: '0.3.9',
      assetsFile: w.assets,
      emma: true,
    });
    expect(pinnedModel(w.assets)).toEqual(w.pin);
    expect(pinnedModel(w.assets, 'emma')).toEqual(model);
    expect(model.name).toBe('emma-model-0.3.9.tar.gz');
    /** @type {string[]} */
    const downloads = [];
    let offline = true;
    const fetchImpl = async (url = '') => {
      downloads.push(url);
      if (url.endsWith(model.name) && offline) return new Response('', { status: 404 });
      return new Response(new Uint8Array(readFileSync(url.endsWith(model.name) ? file : w.file)));
    };
    const t = captureIo({
      root: w.root,
      env: { ECHAN_HOME: home },
      settingsFile: config,
      fetch: /** @type {typeof fetch} */ (fetchImpl),
    });
    expect(await main(['fetch'], t.deps)).toBe(1);
    expect(t.err.join(' ')).toContain('echan fetch --model emma --file');
    expect(existsSync(path.join(home, 'model', 'rig.p2lrt'))).toBe(true);
    expect(existsSync(avatar)).toBe(false);
    offline = false;
    expect(await main(['fetch'], t.deps)).toBe(0);
    expect(readFileSync(path.join(avatar, 'rig.json'), 'utf8')).toBe('content of rig.json');
    expect(await main(['fetch'], t.deps)).toBe(0);
    expect(downloads).toHaveLength(3);
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ model: 'mine' });
    expect(await main(['fetch', '--model', 'emma', '--file', file, '--force'], t.deps)).toBe(0);
    const ctx = { env: { ECHAN_HOME: home } };
    expect(modelChoices({ ctx }).map((entry) => entry.name)).toEqual(['echan', 'Emma']);
    const backup = readdirSync(path.dirname(avatar)).find((f) => f.startsWith('.Emma.old-'));
    expect(backup).toBeDefined();
    expect(readFileSync(path.join(path.dirname(avatar), String(backup), 'rig.json'), 'utf8')).toBe(
      'content of rig.json'
    );
    expect(await main(['fetch', '--model', 'unknown'], t.deps)).toBe(2);
    await packModel({
      modelDir: w.model,
      licenseFile: path.join(w.root, 'LICENSE'),
      outDir: w.root,
      version: '2.4',
      assetsFile: w.assets,
    });
    expect(pinnedModel(w.assets, 'emma')).toEqual(model);
  });

  it('suggests and applies an Emma-only repair for an incomplete Emma folder', async () => {
    const w = await packed();
    const { file } = await packModel({
      modelDir: w.model,
      licenseFile: path.join(w.root, 'LICENSE'),
      outDir: w.root,
      version: '0.3.9',
      assetsFile: w.assets,
      emma: true,
    });
    const home = path.dirname(w.model);
    const dir = path.join(home, 'models', 'avatars', 'Emma');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'local.txt'), 'keep');
    const fetch = vi.fn(async () => new Response(new Uint8Array(readFileSync(file))));
    const t = captureIo({
      root: w.root,
      env: { ECHAN_HOME: home },
      fetch,
    });
    expect(await main(['fetch'], t.deps)).toBe(1);
    expect(t.err.join(' ')).toContain('echan fetch --model emma --force');
    expect(fetch).not.toHaveBeenCalled();
    expect(await main(['fetch', '--model', 'emma', '--force'], t.deps)).toBe(0);
    expect(existsSync(path.join(dir, 'rig.p2lrt'))).toBe(true);
    expect(readdirSync(home).some((f) => f.startsWith('model.old-'))).toBe(false);
    const kept = readdirSync(path.dirname(dir)).find((f) => f.startsWith('.Emma.old-'));
    expect(readFileSync(path.join(path.dirname(dir), String(kept), 'local.txt'), 'utf8')).toBe(
      'keep'
    );
  });

  it('skips empty optional Emma pins but rejects a broken release entry', async () => {
    const w = await packed();
    const offline = vi.fn(async () => new Response('', { status: 404 }));
    const t = io(w.root, w.model, { env: { ECHAN_HOME: path.dirname(w.model) }, fetch: offline });
    for (const emma of [
      null,
      { version: null },
      { version: null, sha256: null, tag: null, name: null, bytes: null },
    ]) {
      writeFileSync(w.assets, JSON.stringify({ schema: 1, model: w.pin, emma }));
      expect(await main(['fetch'], t.deps)).toBe(0);
      expect(await main(['fetch', '--model', 'emma'], t.deps)).toBe(1);
    }
    writeFileSync(
      w.assets,
      JSON.stringify({ schema: 1, model: w.pin, emma: { ...w.pin, sha256: 'invalid' } })
    );
    expect(await main(['fetch'], t.deps)).toBe(1);
    expect(t.err.at(-1)).toMatch(/invalid pinned model/);
    for (const emma of [false, true, [], 0, '']) {
      writeFileSync(w.assets, JSON.stringify({ schema: 1, model: w.pin, emma }));
      expect(await main(['fetch'], t.deps)).toBe(1);
    }
    expect(offline).not.toHaveBeenCalled();
  });

  it('keeps the built-in model selectable regardless of directory case on case-insensitive volumes', async (ctx) => {
    const w = await packed();
    const home = path.dirname(w.model);
    renameSync(w.model, path.join(home, 'Model'));
    if (!existsSync(w.model)) return ctx.skip();
    const t = captureIo({ root: w.root, env: { ECHAN_HOME: home } });
    expect(await main(['fetch'], t.deps)).toBe(0);
    expect(await main(['fetch', '--file', w.file, '--force'], t.deps)).toBe(0);
    expect(modelChoices({ ctx: { env: { ECHAN_HOME: home } } }).map((m) => m.name)).toEqual([
      'echan',
    ]);
  });

  it('preserves linked Emma backups without listing them as models', async () => {
    const w = await packed();
    const home = path.dirname(w.model);
    const parent = path.join(home, 'models', 'avatars');
    mkdirSync(parent, { recursive: true });
    const source = path.join(home, 'models', 'originals', 'Emma');
    mkdirSync(source, { recursive: true });
    for (const f of REQUIRED_FILES) writeFileSync(path.join(source, f), 'original');
    const windows = process.platform === 'win32';
    symlinkSync(
      windows ? source : path.relative(parent, source),
      path.join(parent, 'Emma'),
      windows ? 'junction' : 'dir'
    );
    writeFileSync(
      w.assets,
      JSON.stringify({
        schema: 1,
        model: w.pin,
        emma: { ...w.pin, name: 'emma-model-0.3.9.tar.gz' },
      })
    );
    const env = { ECHAN_HOME: home };
    const t = captureIo({ root: w.root, env });
    expect(await main(['fetch', '--model', 'emma', '--file', w.file, '--force'], t.deps)).toBe(0);
    const backup = readdirSync(parent).find((f) => f.startsWith('.Emma.old-'));
    expect(backup).toBeDefined();
    expect(readFileSync(path.join(parent, String(backup), 'rig.json'), 'utf8')).toBe('original');
    expect(modelChoices({ ctx: { env } }).map((m) => m.name)).toEqual(['echan', 'Emma']);
  });

  it('does not skip or replace a different case spelling on a case-insensitive volume', async (ctx) => {
    const w = await packed();
    const home = path.dirname(w.model);
    const parent = path.join(home, 'models', 'avatars');
    const dir = path.join(parent, 'emma');
    mkdirSync(dir, { recursive: true });
    if (!existsSync(path.join(parent, 'Emma'))) return ctx.skip();
    for (const f of REQUIRED_FILES) writeFileSync(path.join(dir, f), 'original');
    const settingsFile = path.join(home, 'config.json');
    writeFileSync(settingsFile, JSON.stringify({ model: 'emma' }));
    writeFileSync(
      w.assets,
      JSON.stringify({
        schema: 1,
        model: w.pin,
        emma: { ...w.pin, name: 'emma-model-0.3.9.tar.gz' },
      })
    );
    const t = captureIo({ root: w.root, env: { ECHAN_HOME: home }, settingsFile });
    for (const args of [[], ['--model', 'emma', '--file', w.file, '--force']]) {
      expect(await main(['fetch', ...args], t.deps)).toBe(1);
      expect(t.err.at(-1)).toMatch(/Fix:.*"emma"/);
    }
    expect(readdirSync(parent)).toEqual(['emma']);
    expect(readFileSync(path.join(dir, 'rig.json'), 'utf8')).toBe('original');
    expect(JSON.parse(readFileSync(settingsFile, 'utf8')).model).toBe('emma');
  });

  it('preserves the E-chan pin when packing the active Emma without --model', async () => {
    const w = await packed();
    const home = fresh(),
      settingsFile = path.join(home, 'config.json');
    const dir = path.join(home, 'models', 'avatars', 'Emma');
    mkdirSync(dir, { recursive: true });
    for (const f of REQUIRED_FILES) writeFileSync(path.join(dir, f), f);
    writeFileSync(settingsFile, JSON.stringify({ model: 'Emma' }));
    const t = captureIo({ root: w.root, env: { ECHAN_HOME: home }, settingsFile });
    expect(await main(['pack-model', '--version', '0.3.9', '--out', w.root], t.deps)).toBe(0);
    expect(pinnedModel(w.assets)).toEqual(w.pin);
    expect(pinnedModel(w.assets, 'emma').name).toBe('emma-model-0.3.9.tar.gz');
  });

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

  it('packs the active library model, or one named with --model, without deps.modelDir', async () => {
    const w = world();
    const home = path.join(w.root, 'data');
    for (const name of ['mine', 'other']) {
      const dir = path.join(home, 'models', 'avatars', name);
      mkdirSync(dir, { recursive: true });
      for (const f of [...REQUIRED_FILES, 'web_ui.json']) writeFileSync(path.join(dir, f), f);
    }
    // Incompressible padding so the packed sizes show which folder was packed.
    writeFileSync(path.join(home, 'models', 'avatars', 'other', 'rig.p2lrt'), randomBytes(4096));
    const settingsFile = path.join(home, 'config.json');
    writeFileSync(settingsFile, JSON.stringify({ model: 'mine' }));
    const t = captureIo({ root: w.root, env: { ECHAN_HOME: home }, settingsFile });
    expect(await main(['pack-model', '--version', '2.4', '--out', w.root], t.deps)).toBe(0);
    const first = JSON.parse(readFileSync(w.assets, 'utf8')).model;
    expect(first.version).toBe('2.4');
    expect(first.bytes).toBeLessThan(4096);
    expect(
      await main(['pack-model', '--version', '2.5', '--model', 'other', '--out', w.root], t.deps)
    ).toBe(0);
    const second = JSON.parse(readFileSync(w.assets, 'utf8')).model;
    expect(second.version).toBe('2.5');
    expect(second.bytes).toBeGreaterThan(first.bytes + 2048);
    t.err.length = 0;
    expect(
      await main(['pack-model', '--version', '2.6', '--model', 'missing', '--out', w.root], t.deps)
    ).toBe(1);
    expect(t.err.join('\n')).toMatch(/model "missing" is not installed/);

    // ECHAN_MODEL picks the default folder unless --model is given.
    const override = captureIo({
      root: w.root,
      env: { ECHAN_HOME: home, ECHAN_MODEL: path.join(home, 'models', 'avatars', 'other') },
      settingsFile,
    });
    expect(await main(['pack-model', '--version', '2.7', '--out', w.root], override.deps)).toBe(0);
    expect(JSON.parse(readFileSync(w.assets, 'utf8')).model.bytes).toBeGreaterThan(4096);
    const badOverride = captureIo({
      root: w.root,
      env: { ECHAN_HOME: home, ECHAN_MODEL: path.join(home, 'nope') },
      settingsFile,
    });
    expect(await main(['pack-model', '--version', '2.8', '--out', w.root], badOverride.deps)).toBe(
      1
    );
    expect(badOverride.err.join('\n')).toMatch(/ECHAN_MODEL model folder is not installed/);
    // --model still wins over ECHAN_MODEL.
    const both = captureIo({
      root: w.root,
      env: { ECHAN_HOME: home, ECHAN_MODEL: path.join(home, 'models', 'avatars', 'other') },
      settingsFile,
    });
    expect(
      await main(['pack-model', '--version', '2.9', '--model', 'mine', '--out', w.root], both.deps)
    ).toBe(0);
    expect(JSON.parse(readFileSync(w.assets, 'utf8')).model.bytes).toBeLessThan(4096);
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
