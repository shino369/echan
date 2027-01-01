import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { link, mkdir, rm, rmdir } from 'node:fs/promises';
import { tarBinary } from '../cli/assets.js';
import { fresh } from './support.js';
import { prepareVoice, voicePlan, windowsExecutable } from '../cli/voice-setup.js';
import { installAsset, run, weights } from '../cli/voice-assets.js';
import * as assets from '../cli/voice-assets.js';
import * as voices from '../src/voice/english.js';
import { managedServer } from '../src/voice/vox.js';
import { activatePrepared } from '../src/voice/voice.js';
import os from 'node:os';

vi.mock('node:fs/promises', { spy: true });
vi.mock('node:child_process', { spy: true });

let dir = '';
const ui = () => ({ signal: new AbortController().signal, report: vi.fn() });
const sample = { pcm: Buffer.alloc(24000, 37), rate: 24000 };
test('cancelling startup stops only services spawned by the pending activation', async () => {
  const abort = new AbortController();
  const kill = vi.fn(),
    commit = vi.fn();
  const start = vi.fn(async (_args, own) => {
    own({ kill, unref: vi.fn() });
    abort.abort();
    return 0;
  });
  await expect(
    activatePrepared([], { check: vi.fn(), saved: vi.fn() }, commit, abort.signal, start, fresh())
  ).rejects.toThrow();
  expect(kill).toHaveBeenCalledTimes(1);
  expect(commit).not.toHaveBeenCalled();
});
test('a successful activation hands off services once and leaves them running', async () => {
  const abort = new AbortController();
  const kill = vi.fn(),
    commit = vi.fn();
  expect(
    await activatePrepared(
      [],
      { check: vi.fn(), saved: vi.fn() },
      commit,
      abort.signal,
      async (_args, own) => {
        own?.({ kill, unref: vi.fn() });
        return 0;
      },
      fresh()
    )
  ).toBe(0);
  abort.abort();
  expect(kill).not.toHaveBeenCalled();
  expect(commit).toHaveBeenCalledTimes(1);
});
beforeEach(() => {
  dir = fresh();
  vi.stubEnv('ECHAN_HOME', dir);
  vi.stubEnv('ECHAN_KITTEN_PYTHON', undefined);
  vi.stubEnv('ECHAN_KITTEN_CACHE', undefined);
  vi.stubEnv('ECHAN_VOX_DIR', dir);
  vi.stubEnv('ECHAN_VOX_SERVER', process.execPath);
  vi.stubEnv('ECHAN_ENGLISH_DRAMA', path.join(dir, 'whisper.gguf'));
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function put(/** @type {string} */ file, content = 'sample') {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}
function putWorker(/** @type {string} */ file) {
  mkdirSync(path.dirname(file), { recursive: true });
  const source =
    process.platform === 'win32'
      ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'where.exe')
      : '/usr/bin/true';
  copyFileSync(source, file);
  chmodSync(file, 0o700);
}
test('rejects a worker truncated immediately after its PE signature and file header', () => {
  const file = path.join(dir, 'broken.exe');
  const stub = Buffer.alloc(128);
  stub.write('MZ');
  stub.writeUInt32LE(64, 60);
  stub.write('PE', 64);
  stub.writeUInt16LE(2, 86);
  writeFileSync(file, stub);
  if (process.platform === 'win32') {
    vi.stubEnv('ECHAN_VOX_SERVER', file);
    expect(() => voicePlan('zh')).toThrow('ECHAN_VOX_SERVER');
  }
  expect(windowsExecutable(file)).toBe(false);
});
test('checks PE structure on every host without executing the supplied file', () => {
  const file = path.join(dir, 'partial.exe');
  const header = Buffer.alloc(512);
  const invalid = () => {
    writeFileSync(file, header);
    expect(windowsExecutable(file)).toBe(false);
  };
  expect(windowsExecutable('notes.txt')).toBe(false);
  put(file, 'short');
  expect(windowsExecutable(file)).toBe(false);
  invalid();
  header.write('MZ');
  header.writeUInt32LE(64, 60);
  invalid();
  header.write('PE', 64);
  header.writeUInt16LE(1, 70);
  header.writeUInt16LE(240, 84);
  header.writeUInt16LE(0x2002, 86);
  invalid();
  header.writeUInt16LE(2, 86);
  invalid();
  header.writeUInt16LE(0x20b, 88);
  header.writeUInt16LE(16, 70);
  invalid();
  header.writeUInt16LE(1, 70);
  const section = 88 + 240;
  header.writeUInt32LE(4096, section + 16);
  header.writeUInt32LE(512, section + 20);
  invalid();
});
function speechSettings(speech = process.execPath, device = 'auto') {
  put(path.join(dir, 'config.json'), JSON.stringify({ tts: { speech, device } }));
}
const asset = {
  url: 'https://example.org/mock',
  hash: createHash('sha256').update('vox').digest('hex'),
  bytes: 3,
};
test('a filesystem without hard links is rejected before requesting any bytes', async () => {
  vi.mocked(link).mockRejectedValueOnce(Object.assign(Error('unsupported'), { code: 'ENOTSUP' }));
  vi.mocked(fetch).mockResolvedValue(new Response('vox'));
  await expect(installAsset(asset, path.join(dir, 'model'), ui())).rejects.toThrow(/hard link/i);
  expect(fetch).not.toHaveBeenCalled();
  expect(readdirSync(dir)).toEqual([]);
});
test('does not replace a file created by another process during download', async () => {
  const file = path.join(dir, 'model');
  vi.mocked(fetch).mockImplementation(async () => {
    put(file, 'new owner');
    return new Response('vox');
  });
  await expect(installAsset(asset, file, ui())).rejects.toThrow();
  expect(readFileSync(file, 'utf8')).toBe('new owner');
});
test('rejects conflicting runtime destinations before transfer', async () => {
  put(path.join(dir, 'bin', 'other'));
  await expect(installAsset(asset, path.join(dir, 'bin', 'tool'), ui(), true)).rejects.toThrow(
    /already exists/
  );
  expect(fetch).not.toHaveBeenCalled();
  expect(readdirSync(path.join(dir, 'bin'))).toEqual(['other']);
});
test('does not start runtime setup over an incomplete virtual environment', async () => {
  put(path.join(dir, 'kitten', 'venv', 'keep'));
  const ask = vi.fn();
  await expect(prepareVoice('en', { ask })).rejects.toThrow(/venv/);
  expect(ask).not.toHaveBeenCalled();
});
test('reports missing permissions rather than suggesting removal of the setup lock', async () => {
  vi.mocked(mkdir)
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(Object.assign(Error('permission denied'), { code: 'EACCES' }));
  await expect(prepareVoice('zh', { yes: true })).rejects.toThrow('permission denied');
});
test('a configured directory cannot be used as a worker', () => {
  vi.stubEnv('ECHAN_VOX_SERVER', dir);
  vi.stubEnv('ECHAN_KITTEN_PYTHON', dir);
  expect(() => voicePlan('zh')).toThrow('ECHAN_VOX_SERVER');
  expect(() => voicePlan('en')).toThrow('ECHAN_KITTEN_PYTHON');
});
test('missing speech.cpp prevents the Drama download prompt', async () => {
  put(
    path.join(dir, 'config.json'),
    JSON.stringify({ tts: { speech: path.join(dir, 'missing') } })
  );
  const ask = vi.fn();
  await expect(prepareVoice('en-whisper', { ask })).rejects.toThrow(/speech\.cpp/);
  expect(ask).not.toHaveBeenCalled();
});
test('a non-executable document cannot start a model download', async () => {
  const worker = path.join(dir, 'doc.md');
  put(worker);
  vi.stubEnv('ECHAN_VOX_SERVER', worker);
  await expect(prepareVoice('zh', { yes: true })).rejects.toThrow('ECHAN_VOX_SERVER');
  expect(fetch).not.toHaveBeenCalled();
});
test('invalid projector destinations block even the first model download', async () => {
  mkdirSync(path.join(dir, 'mmproj-VoxCPM2-BF16.gguf'));
  await expect(prepareVoice('zh', { yes: true })).rejects.toThrow(/regular file/);
  expect(fetch).not.toHaveBeenCalled();
});
test('a directory in the Kitten snapshot fails before requesting runtime installation', async () => {
  const repo = path.join(dir, 'kitten', 'cache', 'models--KittenML--kitten-tts-2');
  const rev = 'a'.repeat(40);
  put(path.join(repo, 'refs/main'), rev);
  mkdirSync(path.join(repo, 'snapshots', rev, 'lm/model-ternary.safetensors'), { recursive: true });
  const ask = vi.fn();
  await expect(prepareVoice('en', { ask })).rejects.toThrow(/regular file/);
  expect(ask).not.toHaveBeenCalled();
});
test('cancelling synthesis holds the setup lock until the probe worker closes', async () => {
  put(path.join(dir, 'VoxCPM2-BF16.gguf'));
  put(path.join(dir, 'mmproj-VoxCPM2-BF16.gguf'));
  const abort = new AbortController();
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  vi.mocked(spawn).mockImplementationOnce(() => {
    setImmediate(() => abort.abort());
    return /** @type {any} */ (child);
  });
  const lock = path.join(dir, 'voice-tools', 'setup.lock');
  const done = vi.fn();
  const pending = prepareVoice('zh', { signal: abort.signal }).catch((error) =>
    done(error.message)
  );
  await vi.waitFor(() => expect(child.kill).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 30));
  const held = existsSync(lock) && !done.mock.calls.length;
  child.emit('close', 1);
  await pending;
  expect(held).toBe(true);
  expect(existsSync(lock)).toBe(false);
  expect(done).toHaveBeenCalledWith('Voice setup cancelled.');
});
test('unlock failure preserves both the primary error and retry instructions', async () => {
  put(path.join(dir, 'VoxCPM2-BF16.gguf'));
  put(path.join(dir, 'mmproj-VoxCPM2-BF16.gguf'));
  vi.mocked(rmdir).mockRejectedValueOnce(Error('busy'));
  const report = vi.fn();
  await expect(
    prepareVoice('zh', {
      probe: async () => {
        throw Error('model invalid');
      },
      report,
    })
  ).rejects.toThrow('model invalid');
  expect(report).toHaveBeenCalledWith(expect.stringContaining('setup.lock'));
});
test('unsupported runtime builds fail before prompting', async () => {
  const platform = process.platform + '-' + process.arch;
  const saved = assets.builds[platform];
  const ask = vi.fn();
  try {
    delete assets.builds[platform];
    await expect(prepareVoice('en', { ask })).rejects.toThrow('Install Kitten manually');
    vi.stubEnv('PATH', undefined);
    vi.stubEnv('ECHAN_VOX_SERVER', undefined);
    vi.spyOn(os, 'homedir').mockReturnValue(dir);
    await expect(prepareVoice('zh', { ask })).rejects.toThrow('Install llama-server');
    expect(ask).not.toHaveBeenCalled();
  } finally {
    assets.builds[platform] = saved;
  }
});
test('checks a worker in PATH using platform-specific executable rules', () => {
  const win = process.platform === 'win32';
  const exe = win ? 'Vox.EXE' : 'vox';
  const file = path.join(dir, exe);
  putWorker(file);
  vi.stubEnv('PATH', win ? '"' + dir + '"' : dir);
  vi.stubEnv('ECHAN_VOX_SERVER', exe);
  if (!win) {
    chmodSync(file, 0o600);
    expect(() => voicePlan('zh')).toThrow('ECHAN_VOX_SERVER');
    chmodSync(file, 0o700);
  }
  expect(voicePlan('zh').steps).toHaveLength(2);
});
test('a cancelled child must close before setup can reject or clean up', async () => {
  const child = Object.assign(new EventEmitter(), { pid: 47, kill: vi.fn() });
  vi.mocked(spawn).mockReturnValueOnce(/** @type {any} */ (child));
  const abort = new AbortController(),
    settled = vi.fn();
  const pending = run('test', [], { signal: abort.signal, report: vi.fn() }, 'setup').catch(
    (error) => settled(error.message)
  );
  abort.abort();
  child.emit('error', abort.signal.reason);
  await new Promise((resolve) => setImmediate(resolve));
  expect(settled).not.toHaveBeenCalled();
  child.emit('close', null, 'SIGTERM');
  await pending;
  expect(settled).toHaveBeenCalledWith('Voice setup cancelled.');
});
test('a cleanup failure does not hide the original error', async () => {
  vi.mocked(fetch).mockRejectedValueOnce(Error('network failed'));
  vi.mocked(rm).mockRejectedValueOnce(Error('cleanup failed'));
  await expect(installAsset(asset, path.join(dir, 'model'), ui())).rejects.toThrow(
    'network failed'
  );
});
test('checks hash, reports progress, and never overwrites existing files', async () => {
  const file = path.join(dir, 'voice');
  vi.mocked(fetch).mockImplementation(async () => new Response('vox'));
  const status = ui();
  await installAsset(asset, file, status);
  expect(readFileSync(file, 'utf8')).toBe('vox');
  expect(status.report).toHaveBeenCalledWith('mock · 100%');
  put(file, 'old');
  await expect(installAsset(asset, file, ui())).rejects.toThrow();
  expect(readFileSync(file, 'utf8')).toBe('old');
  expect(readdirSync(dir)).toEqual(['voice']);
});
test('extracts a verified runtime with its adjacent libraries and rejects missing executables', async () => {
  const src = path.join(dir, 'package');
  put(path.join(src, 'bin', 'tool'));
  put(path.join(src, 'bin', 'library'));
  const archive = execFileSync(tarBinary(), ['-czf', '-', 'bin'], { cwd: src, windowsHide: true });
  const spec = {
    ...asset,
    bytes: archive.length,
    hash: createHash('sha256').update(archive).digest('hex'),
  };
  vi.mocked(fetch).mockImplementation(async () => new Response(new Uint8Array(archive)));
  const dest = path.join(dir, 'installed');
  await expect(installAsset(spec, path.join(dest, 'other'), ui(), true)).rejects.toThrow(
    'Missing other'
  );
  expect(existsSync(dest)).toBe(false);
  await installAsset(spec, path.join(dest, 'tool'), ui(), true);
  expect(readdirSync(dest).sort()).toEqual(['library', 'tool']);
});
test('an incomplete install cannot produce a readiness stamp or request a preview', async () => {
  vi.spyOn(assets, 'installAsset').mockResolvedValue(undefined);
  const preview = vi.fn();
  await expect(prepareVoice('zh', { yes: true, preview })).rejects.toThrow('incomplete');
  expect(preview).not.toHaveBeenCalled();
  expect(existsSync(path.join(dir, 'voice-tools', 'zh.ready'))).toBe(false);
});
test('an explicit cancellation after the offline sample prevents confirmation', async () => {
  const stop = new AbortController(),
    preview = vi.fn();
  put(path.join(dir, 'VoxCPM2-BF16.gguf'));
  put(path.join(dir, 'mmproj-VoxCPM2-BF16.gguf'));
  vi.spyOn(voices, 'englishTake').mockImplementation(
    async (_cfg, _line, _whisper, _seed, alive) => {
      expect(alive()).toBe(true);
      stop.abort();
      expect(alive()).toBe(false);
      return sample;
    }
  );
  await expect(prepareVoice('zh', { signal: stop.signal, preview })).rejects.toThrow();
  expect(preview).not.toHaveBeenCalled();
  expect(readdirSync(path.join(dir, 'voice-tools'))).toEqual([]);
});
test.each([
  ['v', 'incomplete'],
  ['bad', 'SHA-256'],
  ['oversize', 'size'],
  ['', 'HTTP 403'],
])('rejects bad data %s before extraction', async (text, error) => {
  vi.mocked(fetch).mockResolvedValue(new Response(text, { status: text ? 200 : 403 }));
  await expect(installAsset(asset, path.join(dir, 'bin', 'program'), ui(), true)).rejects.toThrow(
    error
  );
  expect(readdirSync(dir)).toEqual([]);
});
test('a cancelled stream publishes no weights', async () => {
  const abort = new AbortController();
  vi.mocked(fetch).mockResolvedValue(new Response('vox'));
  await expect(
    installAsset(asset, path.join(dir, 'voice'), {
      signal: abort.signal,
      report: (t) => {
        if (t.includes('%')) abort.abort();
      },
    })
  ).rejects.toThrow();
  expect(readdirSync(dir)).toEqual([]);
});
test('subprocess failures include the step but no child output', async () => {
  await run(process.execPath, ['--version'], ui(), 'probe');
  await expect(run(process.execPath, ['--invalid-option'], ui(), 'setup')).rejects.toThrow(
    'setup failed'
  );
  await expect(run(path.join(dir, 'missing'), [], ui(), 'tool')).rejects.toThrow('tool failed');
});
test.each(/** @type {const} */ (['en', 'zh', 'en-whisper']))(
  'approval required for missing %s assets',
  async (kind) => {
    if (kind === 'en-whisper') speechSettings();
    const before = readdirSync(dir);
    const ask = vi.fn(async () => 'n');
    await expect(prepareVoice(kind, {})).rejects.toThrow('voice setup ' + kind + ' --yes');
    await expect(prepareVoice(kind, { ask })).rejects.toThrow('cancelled');
    expect(ask).toHaveBeenCalledWith(
      expect.stringContaining(
        kind === 'en-whisper' ? '20.79 GB' : kind === 'en' ? '2.1 GB' : '2.95 GB'
      )
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual(before);
  }
);
test('explicitly configured missing executables are never replaced', () => {
  vi.stubEnv('ECHAN_KITTEN_PYTHON', path.join(dir, 'custom'));
  vi.stubEnv('ECHAN_VOX_SERVER', path.join(dir, 'other'));
  expect(() => voicePlan('en')).toThrow('ECHAN_KITTEN_PYTHON');
  expect(() => voicePlan('zh')).toThrow('ECHAN_VOX_SERVER');
});
test('English whisper is an independent, one-file download', async () => {
  speechSettings();
  const install = vi.spyOn(assets, 'installAsset').mockImplementation(async (_, file) => put(file));
  const probe = vi.fn(async () => sample);
  await prepareVoice('en-whisper', { yes: true, probe });
  expect(probe).toHaveBeenCalledWith('en-whisper', expect.anything());
  await prepareVoice('en-whisper', {});
  expect(install).toHaveBeenCalledTimes(1);
  expect(install.mock.calls[0][0]).toBe(weights[2]);
  expect(existsSync(path.join(dir, 'kitten'))).toBe(false);
});
test('existing Drama files still need an offline worker check', async () => {
  speechSettings();
  put(path.join(dir, 'whisper.gguf'), 'not a GGUF');
  const take = vi.spyOn(voices, 'englishTake').mockRejectedValue(Error('invalid model'));
  await expect(prepareVoice('en-whisper', {})).rejects.toThrow('invalid model');
  expect(take).toHaveBeenCalledWith(
    expect.objectContaining({ language: 'en' }),
    expect.any(String),
    true,
    undefined,
    expect.any(Function)
  );
});
test('changing the device or speech worker invalidates a cached whisper check', async () => {
  speechSettings();
  put(path.join(dir, 'whisper.gguf'));
  const probe = vi.fn(async () => sample);
  await prepareVoice('en-whisper', { probe });
  speechSettings(process.execPath, 'cpu');
  await prepareVoice('en-whisper', { probe });
  const other = path.join(dir, 'other.exe');
  putWorker(other);
  speechSettings(other, 'cpu');
  await prepareVoice('en-whisper', { probe });
  expect(probe).toHaveBeenCalledTimes(3);
  speechSettings('missing-worker', 'cpu');
  await expect(prepareVoice('en-whisper', { probe })).rejects.toThrow(/speech\.cpp/);
});
test('rechecks an approved plan when someone else finishes setup during consent', async () => {
  const install = vi.spyOn(assets, 'installAsset').mockRejectedValue(Error('duplicate download'));
  await prepareVoice('zh', {
    ask: async () => {
      put(path.join(dir, 'VoxCPM2-BF16.gguf'));
      put(path.join(dir, 'mmproj-VoxCPM2-BF16.gguf'));
      return 'yes';
    },
    probe: async () => sample,
  });
  expect(install).not.toHaveBeenCalled();
});
test('does not redownload when a concurrent installer has already validated the voice', async () => {
  const probe = vi.fn(async () => sample);
  await prepareVoice('zh', {
    probe,
    ask: async () => {
      put(path.join(dir, 'VoxCPM2-BF16.gguf'));
      put(path.join(dir, 'mmproj-VoxCPM2-BF16.gguf'));
      await prepareVoice('zh', { probe });
      return 'yes';
    },
  });
  expect(probe).toHaveBeenCalledTimes(1);
  expect(fetch).not.toHaveBeenCalled();
});
test('a newly required download needs fresh consent', async () => {
  put(path.join(dir, 'VoxCPM2-BF16.gguf'));
  await expect(
    prepareVoice('zh', {
      ask: async () => {
        vi.stubEnv('ECHAN_VOX_DIR', path.join(dir, 'different'));
        return 'yes';
      },
    })
  ).rejects.toThrow('requirements changed');
  expect(fetch).not.toHaveBeenCalled();
});
test('uses the local server, fills only the missing projector and caches successful validation', async () => {
  put(path.join(dir, 'VoxCPM2-BF16.gguf'));
  const install = vi.spyOn(assets, 'installAsset').mockImplementation(async (_, file) => put(file));
  const probe = vi.fn(async () => sample),
    preview = vi.fn(async () => true);
  await prepareVoice('zh', { ask: async () => 'Yes', probe, preview });
  expect(install).toHaveBeenCalledTimes(1);
  expect(install.mock.calls[0][0]).toBe(weights[1]);
  expect(preview).toHaveBeenCalledWith(sample.pcm, sample.rate);
  await prepareVoice('zh', { probe });
  expect(probe).toHaveBeenCalledTimes(1);
  put(path.join(dir, 'VoxCPM2-BF16.gguf'), 'changed model');
  await prepareVoice('zh', { probe });
  expect(probe).toHaveBeenCalledTimes(2);
});
test('a managed server is installed only when no server exists; failed checks release the lock', async () => {
  vi.stubEnv('ECHAN_VOX_SERVER', undefined);
  vi.stubEnv('PATH', '');
  vi.spyOn(os, 'homedir').mockReturnValue(dir);
  const install = vi.spyOn(assets, 'installAsset').mockImplementation(async (_, file) => {
    if (file === managedServer()) putWorker(file);
    else put(file);
  });
  const take = vi
    .spyOn(voices, 'englishTake')
    .mockResolvedValueOnce({ ...sample, pcm: Buffer.alloc(30000) })
    .mockResolvedValue(sample);
  const stop = vi.spyOn(voices, 'stopEnglish');
  await expect(prepareVoice('zh', { yes: true })).rejects.toThrow('audio');
  expect(install).toHaveBeenCalledTimes(3);
  expect(existsSync(managedServer())).toBe(true);
  await prepareVoice('zh', {});
  expect(take).toHaveBeenCalledTimes(2);
  expect(stop).toHaveBeenCalledTimes(2);
});
test('private Kitten venv, cache, preview rejection and retry do not download Drama', async () => {
  const install = vi.spyOn(assets, 'installAsset').mockImplementation(async (_, file) => {
    putWorker(file);
  });
  const cmd = vi.spyOn(assets, 'run').mockImplementation(async (bin, args) => {
    if (args[0] === 'venv') {
      const python = path.join(
        args.at(-1) ?? '',
        process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'
      );
      putWorker(python);
    }
    if (args.includes('--prepare')) {
      for (const [repo, names] of [
        [
          'KittenML--kitten-tts-2',
          [
            'config.json',
            'lm/model-ternary.safetensors',
            'lm/tokenizer.json',
            'speaker/model.safetensors',
          ],
        ],
        ['ResembleAI--chatterbox-turbo', ['s3gen_meanflow.safetensors']],
      ]) {
        const base = path.join(args[2], 'models--' + repo);
        put(path.join(base, 'refs/main'), 'a'.repeat(40));
        for (const name of names) put(path.join(base, 'snapshots', 'a'.repeat(40), name));
      }
    }
    return undefined;
  });
  const probe = vi.fn(async () => sample);
  await expect(
    prepareVoice('en', { yes: true, probe, preview: async () => false })
  ).rejects.toThrow('cancelled');
  expect(install).toHaveBeenCalledTimes(1);
  expect(cmd.mock.calls.flat(2)).toContain('kittenml==0.9.9');
  expect(cmd.mock.calls.flat(2)).not.toContain('Drama');
  await prepareVoice('en', { probe });
  expect(probe).toHaveBeenCalledTimes(2);
  expect(cmd).toHaveBeenCalledTimes(4);
});
test('failure while bootstrapping never publishes a half-built venv', async () => {
  vi.spyOn(assets, 'installAsset').mockImplementation(async (_, file) => put(file));
  vi.spyOn(assets, 'run').mockRejectedValue(Error('offline'));
  await expect(prepareVoice('en', { yes: true })).rejects.toThrow('offline');
  expect(readdirSync(path.join(dir, 'kitten'))).toEqual([]);
});
test('second setup cannot race a download', async () => {
  const lock = path.join(dir, 'voice-tools/setup.lock');
  mkdirSync(lock, { recursive: true });
  await expect(prepareVoice('zh', { yes: true })).rejects.toThrow('busy');
  expect(existsSync(lock)).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
});

test('Japanese never loads or installs an optional voice', async () => {
  const ask = vi.fn();
  await prepareVoice('ja', { ask });
  expect(ask).not.toHaveBeenCalled();
});
